package com.depot.app.transport

import com.depot.app.crypto.Direction
import com.depot.app.crypto.decodeChunkFrame
import com.depot.app.crypto.decodeCtlFrame
import com.depot.app.crypto.encodeChunkFrame
import com.depot.app.crypto.EncodedChunk
import com.depot.app.crypto.encodeCtlFrame
import java.io.InputStream
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.produce
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.webrtc.DataChannel

class SessionKeys(val kC2D: ByteArray, val kD2C: ByteArray)

/** protocol.md §5.4 — the intersection of both CAPS governs the session. */
private const val CHUNK_FRAME_OVERHEAD = 10 + 16

/** Until the peer's CAPS says otherwise: what any channel carries. */
private const val MIN_CHUNK_CEILING = ASSUMED_MAX_MESSAGE - CHUNK_FRAME_OVERHEAD

/** From this size up, pieces are as large as the channel takes. */
private const val LARGE_FILE_BYTES = 32L * 1024 * 1024

/** How often a Client is told how far through reading a file this is. */
private const val PREPARING_EVERY_MS = 500L

/** How often progress is reported on this phone's own screen. */
private const val PROGRESS_EVERY_MS = 100L

/** Pieces read, packed and sealed ahead of the one being sent. */
private const val PIECES_AHEAD = 8

private val OUR_CAPS = JSONObject()
    .put("type", "CAPS")
    .put("protocolVersion", 1)
    .put("compression", org.json.JSONArray(listOf("deflate", "none")))
    .put("features", org.json.JSONArray(listOf("cdc", "browse", "upload", "pause", "cancel")))

/**
 * SCTP will buffer without bound if fed faster than the link drains, and a
 * large file can queue hundreds of megabytes. Pausing above a high-water
 * mark keeps memory flat and lets the transfer track the actual link speed.
 */
private const val BUFFER_HIGH_WATER = 4L * 1024 * 1024
private const val BUFFER_LOW_WATER = 2L * 1024 * 1024

/**
 * The encrypted `ctl` channel (protocol.md §5.3). Each side encrypts with
 * its own directional key under a monotonically increasing counter and
 * rejects any counter it has already accepted, so the relay can neither
 * read control messages nor replay them.
 */
class CtlCodec(
    private val channel: DataChannel,
    keys: SessionKeys,
    isDepot: Boolean,
) {
    private val sendKey = if (isDepot) keys.kD2C else keys.kC2D
    private val sendDirection = if (isDepot) Direction.DEPOT_TO_CLIENT else Direction.CLIENT_TO_DEPOT
    private val recvKey = if (isDepot) keys.kC2D else keys.kD2C
    private val recvDirection = if (isDepot) Direction.CLIENT_TO_DEPOT else Direction.DEPOT_TO_CLIENT

    private val sendCounter = AtomicLong(0)
    private val sendLock = Any()

    /** Guarded by [sendLock]. */
    private var nextPartId = 0L
    private val assembler = CtlAssembler()

    /*
     * Replay tracking as a sliding window rather than a growing set.
     *
     * Remembering every counter ever accepted is correct and unbounded,
     * and this runs on a phone for as long as a Client stays connected.
     * Counters only increase at the sender, so anything far enough below
     * the highest seen cannot be a legitimate reordering — it is a replay
     * or a frame too late to be worth anything. Refusing those outright
     * bounds the memory without weakening the check.
     */
    private val recent = mutableSetOf<Long>()
    private var highestSeen = -1L

    fun send(msg: JSONObject) {
        val plaintext = msg.toString().toByteArray(Charsets.UTF_8)
        // Claiming the counter and writing the frame are one step.
        // Atomic on its own only stops two senders taking the same
        // number; it does not stop the one that took the later number
        // finishing its encryption first and reaching the channel ahead
        // of the earlier one. ctl is written from the coroutines that
        // answer requests and from whichever thread picks a file, so
        // that overtaking is not hypothetical.
        //
        // Held per frame and not per message. A list of pieces can be
        // megabytes, and this side has to wait for room to send it: the
        // channel refuses more once enough is queued. The
        // receiver gathers PARTs by id, so another message in between is
        // no trouble, and is not made to wait.
        val pieces = ctlParts(plaintext, synchronized(sendLock) { nextPartId++ })
        for (piece in pieces) {
            if (pieces.size > 1) {
                while (
                    channel.state() == DataChannel.State.OPEN &&
                    channel.bufferedAmount() > CTL_BUFFER_HIGH_WATER
                ) {
                    Thread.sleep(10)
                }
            }
            synchronized(sendLock) {
                val frame = encodeCtlFrame(sendKey, sendDirection, sendCounter.getAndIncrement(), piece)
                // Same reason as the chunk path: a refusal here is silent
                // unless it is looked at, and a dropped ctl message is a
                // peer waiting for an answer that will never come.
                if (!channel.send(DataChannel.Buffer(ByteBuffer.wrap(frame), true))) {
                    throw IllegalStateException("the control channel refused a ${frame.size} byte frame")
                }
            }
        }
    }

    /** Returns null for anything undecryptable, malformed, forged or replayed. */
    fun receive(raw: ByteArray): JSONObject? = try {
        val decoded = decodeCtlFrame(recvKey, recvDirection, raw)
        synchronized(recent) {
            if (!accept(decoded.counter)) {
                null // replayed by the relay, or too old to matter
            } else {
                // A PART yields nothing until its message is whole.
                assembler.offer(JSONObject(String(decoded.plaintext, Charsets.UTF_8)))
            }
        }
    } catch (_: Exception) {
        null
    }

    /** Callers hold the lock on [recent]. */
    private fun accept(counter: Long): Boolean {
        if (counter <= highestSeen - REPLAY_WINDOW) return false
        if (!recent.add(counter)) return false
        if (counter > highestSeen) {
            highestSeen = counter
            // Whatever just fell out of the window is refused by the
            // first test from now on, so it need not be remembered.
            recent.removeAll { it <= highestSeen - REPLAY_WINDOW }
        }
        return true
    }

    private companion object {
        const val REPLAY_WINDOW = 1024L
        const val CTL_BUFFER_HIGH_WATER = 1L * 1024 * 1024
    }
}

interface TransferCallbacks {
    fun onManifestSent(transferId: Int, chunkCount: Int)
    fun onChunkSent(index: Int, total: Int, bytesSent: Long, bytesTotal: Long)
    fun onError(message: String)

    /** A file is going out, and has stopped going out, whichever way that ended. */
    fun onServing(name: String, size: Long) = Unit
    fun onServed() = Unit

    /** §5.10 — a Client is sending something up. */
    fun onUploadStarted(name: String, chunkCount: Int) = Unit

    /**
     * It arrived, whole and verified. [where] opens it, or is null when
     * the destination has nothing to open with; [folder] is what to call
     * the place it landed, so the phone can say where to look.
     */
    fun onUploadStored(name: String, size: Long, folder: String, where: String?) = Unit
    fun onUploadProgress(name: String, received: Long, total: Long) = Unit

    /** It will not arrive: it failed, was called off, or the Client went. */
    fun onUploadFailed(name: String, why: String) = Unit
}

/** A file this Depot is willing to serve. */
/**
 * A file this Depot is willing to serve, read when it is asked for.
 *
 * It used to be held in memory, whole, from the moment it was picked —
 * so a picked file's size was capped by what the process could spare,
 * and anything bigger was turned away with "share the folder it is in
 * instead; folders are streamed". Folders were streamed and single files
 * were not, for no reason a user could see. Now both are: a picked file
 * is read from where it lives, on demand, in one forward pass, the same
 * way a file inside a shared folder is.
 */
class OfferedFile(
    val name: String,
    val size: Long,
    val mime: String? = null,
    /**
     * Lets go of whatever keeps this readable — a kept permission, a
     * copy on disk — once it is no longer offered. Android caps how many
     * grants an app may hold, so offers that are never given back would
     * eventually stop new ones from being kept at all.
     */
    val release: () -> Unit = {},
    /** How OfferStore finds it again next time, or null if it cannot be. */
    val source: String? = null,
    val openStream: () -> java.io.InputStream,
) {
    /** Held in memory. For tests, and for nothing large. */
    constructor(name: String, bytes: ByteArray, mime: String? = null) :
        this(name, bytes.size.toLong(), mime, {}, null, { java.io.ByteArrayInputStream(bytes) })
}

/**
 * Depot side of §5.7: answer REQUEST_FILE with a MANIFEST, then stream
 * whatever chunks NEED asks for. Stays running so it can serve repeated
 * NEED rounds, which is how resumption after a dropped connection works.
 */
class FileSender(
    private val channels: DataChannels,
    private val keys: SessionKeys,
    private val source: DepotSource,
    private val scope: CoroutineScope,
    private val cb: TransferCallbacks,
    /**
     * What this phone is connected by, told to the Client in CAPS.
     *
     * Advisory, and only one side can know it: a browser has no way to
     * find out whether the phone it is talking to is paying for every
     * byte. Telling it lets the other direction make the same decision
     * about compression this side already makes — see §5.6.
     */
    private val network: () -> NetworkState = { NetworkState.Unknown },
    /** Called as a transfer starts; what it returns is called as it ends. */
    private val hold: () -> (() -> Unit) = { {} },
) {
    private val ctl = CtlCodec(channels.ctl, keys, isDepot = true)

    /** The largest piece this connection carries, either way (§5.4). */
    private val ourMaxChunkSize = channels.maxMessageBytes - CHUNK_FRAME_OVERHEAD
    // Every ctl message is handled in its own coroutine, so everything
    // here is touched concurrently.
    private val transfers = java.util.concurrent.ConcurrentHashMap<Int, Pair<Manifest, ServableFile>>()
    private val nextTransferId = java.util.concurrent.atomic.AtomicInteger(1)

    /** Transfers the Client has asked to hold (§5.8), by id. */
    private val paused = java.util.concurrent.ConcurrentHashMap.newKeySet<Int>()

    /** And those it has given up on. */
    private val cancelled = java.util.concurrent.ConcurrentHashMap.newKeySet<Int>()

    /**
     * §5.10 — uploads in flight, by the id this Depot issued.
     *
     * Assembled on disk, one chunk in memory at a time. The first version
     * held every chunk in a map and then copied them all into a second
     * array to join them, so an upload needed twice its own size in heap
     * — more than many phones give an app for a file of a couple of
     * hundred megabytes, well inside the limit this Depot advertised. It
     * would have taken the service down rather than said no.
     */
    private class Upload(
        val chunks: List<ChunkInfo>,
        val fileHash: String,
        val target: WritableTarget,
        val reserved: String,
        val size: Long,
        /** Where the bytes gather until the whole file has verified. */
        val part: java.io.File,
        val letGo: () -> Unit,
    ) {
        val out = java.io.RandomAccessFile(part, "rw").apply { setLength(size) }
        /** For the phone's own screen. */
        val received = AtomicLong(0)

        @Volatile
        var shownAt = 0L
        val outstanding = java.util.Collections.synchronizedSet(chunks.map { it.index }.toMutableSet())

        /** Closes and removes the part file. Safe to call more than once. */
        fun discard() {
            runCatching { out.close() }
            part.delete()
            letGo()
        }

        /** Held by the Client (§5.8): silence is what was asked for. */
        @Volatile
        var paused = false

        /** Reset by each chunk that lands; firing gives the name back. */
        @Volatile
        var stall: kotlinx.coroutines.Job? = null
    }

    /**
     * How long an upload may hear nothing before it is given up on.
     *
     * A gap, not a total, for the same reason the download side measures
     * one. The Client half of §5.10 has had this since it was written;
     * this half had nothing at all, so an upload that died mid-flight
     * held its reservation for the life of the session and left the
     * empty file behind for ever.
     */
    private val uploadStallMs = 30_000L

    private val uploads = java.util.concurrent.ConcurrentHashMap<Int, Upload>()
    private val nextUploadId = java.util.concurrent.atomic.AtomicInteger(1)
    /**
     * What the peer said it accepts, or the floor until it says.
     *
     * Awaiting CAPS before answering REQUEST_FILE meant a CAPS that
     * never arrived hung the first fetch for ever with nothing on
     * screen to explain it. Starting at §5.5's lowest tier and letting
     * CAPS raise the ceiling costs nothing — the adaptive sizer starts
     * at that tier anyway — and can only ever send less than the peer
     * is willing to take.
     */
    @Volatile
    private var peerMaxChunkSize = MIN_CHUNK_CEILING
    private val chunkSizer = AdaptiveChunkSize()
    private var sampler: Job? = null

    /** Installs the ctl observer and sends our CAPS. */
    fun start(onCtl: (JSONObject) -> Unit) {
        channels.ctl.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = Unit
            override fun onMessage(buffer: DataChannel.Buffer) {
                val raw = ByteArray(buffer.data.remaining()).also { buffer.data.get(it) }
                val msg = ctl.receive(raw) ?: return
                // Here and not in a coroutine of its own like the rest: a
                // pause and the resume after it must land in that order.
                when (msg.optString("type")) {
                    "PAUSE" -> onPause(msg)
                    "CANCEL" -> onCancel(msg)
                    else -> onCtl(msg)
                }
            }
        })
        // §5.10 — uploaded chunks arrive on the same channel served ones
        // go out on. One standing observer rather than one per upload:
        // the channel belongs to the session.
        channels.data.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = Unit
            override fun onMessage(buffer: DataChannel.Buffer) {
                val raw = ByteArray(buffer.data.remaining()).also { buffer.data.get(it) }
                onUploadChunk(raw)
            }
        })

        // A fresh object each time: OUR_CAPS is shared and the network
        // can change under a session that is already running.
        val net = network()
        ctl.send(
            JSONObject(OUR_CAPS.toString())
                .put("maxChunkSize", ourMaxChunkSize)
                .put("network", net.type.wireName())
                .put("metered", net.metered),
        )

        // protocol.md §5.5. Sampling on a timer rather than once per
        // transfer is what gives the EWMA anything to smooth: a single
        // reading per file would make the averaging decorative.
        sampler = scope.launch {
            while (isActive) {
                runCatching { sampleNetwork(channels.pc) }.getOrNull()?.let(chunkSizer::update)
                delay(2000)
            }
        }
    }

    /**
     * Nothing in here is allowed to fail quietly.
     *
     * Each message runs in its own coroutine, and only `source.open` was
     * guarded — so a stream that would not open, a document the provider
     * had stopped sharing, or anything else thrown while building a
     * manifest or reading a chunk escaped, killed the coroutine, and sent
     * the Client nothing at all. What the Client saw was a transfer card
     * that never moved: it had asked for a file and no MANIFEST, no
     * chunk and no ERROR ever came back. Reloading the page appeared to
     * fix it because that built a whole new session.
     *
     * Now every path ends in either an answer or an ERROR, and the
     * session survives to serve the next request.
     */
    suspend fun handle(msg: JSONObject) {
        val type = msg.optString("type")
        try {
            when (type) {
                "CAPS" -> peerMaxChunkSize = msg.optInt("maxChunkSize", MIN_CHUNK_CEILING)
                "LIST" -> handleList(msg)
                "REQUEST_FILE" -> handleRequestFile(msg)
                "NEED" -> handleNeed(msg)
                "PUT" -> handlePut(msg)
            }
        } catch (e: CancellationException) {
            throw e // the session is shutting down; not this Client's problem
        } catch (e: Exception) {
            val reason = e.message ?: e.toString()
            runCatching {
                ctl.send(JSONObject().put("type", "ERROR").put("message", reason))
            }
            cb.onError("$type failed: $reason")
        }
    }

    /** protocol.md §5.9. */
    private fun handleList(msg: JSONObject) {
        val handle = msg.optString("handle")
        val entries = org.json.JSONArray()
        for (entry in runCatching { source.list(handle) }.getOrDefault(emptyList())) {
            val o = JSONObject()
                .put("handle", entry.handle)
                .put("name", entry.name)
                .put("kind", if (entry.isDirectory) "dir" else "file")
            entry.size?.let { o.put("size", it) }
            entry.modifiedAt?.let { o.put("modifiedAt", it) }
            entry.count?.let { o.put("count", it) }
            entry.mime?.let { o.put("mime", it) }
            entry.writable?.let { o.put("writable", it) }
            entries.put(o)
        }
        ctl.send(JSONObject().put("type", "LIST_OK").put("handle", handle).put("entries", entries))
    }

    private suspend fun handleRequestFile(msg: JSONObject) {
        // An absent handle is the pre-§5.9 meaning, "whatever you are
        // offering" — not the empty string, which is a handle the Client
        // could have sent deliberately.
        val handle = if (msg.has("handle")) msg.optString("handle") else null
        // A throw here is caught by handle(), which answers with ERROR
        // and names the reason rather than a generic stand-in.
        val file = source.open(handle)
        if (file == null) {
            // Deliberately the same answer for "nothing is offered" and
            // "that is not a handle I issued": a Client should not be able
            // to probe which handles exist.
            ctl.send(JSONObject().put("type", "ERROR").put("message", "no such file"))
            return
        }
        val transferId = nextTransferId.getAndIncrement()
        // CAPS bounds this, and is never waited for: see peerMaxChunkSize.
        val maxChunkSize = minOf(ourMaxChunkSize, peerMaxChunkSize)
        // §5.5 picks the target size; CAPS bounds it. The manifest
        // carries the real lengths either way, so the two sides never have
        // to agree about sizing — only about what was actually sent.
        //
        // A large file takes the largest there is whatever the link: the
        // list of its pieces has to cross before the first of them, and
        // at small sizes that list alone is many megabytes.
        val avgSize = if (file.size >= LARGE_FILE_BYTES) maxChunkSize else minOf(chunkSizer.current(), maxChunkSize)
        // The ceiling, not just the average: see cdcParamsForAvg.
        var lastSaidAt = System.currentTimeMillis()
        val letGo = hold()
        val manifest = try {
            buildManifestStreaming(
                transferId,
                file.name,
                cdcParamsForAvg(avgSize, maxChunkSize),
                onProgress = { done ->
                    // Reading a large file takes a while. A Client told
                    // nothing takes a busy phone for one that has gone.
                    val now = System.currentTimeMillis()
                    if (now - lastSaidAt >= PREPARING_EVERY_MS) {
                        lastSaidAt = now
                        val preparing = JSONObject()
                            .put("type", "PREPARING")
                            .put("bytesDone", done)
                            .put("bytesTotal", file.size)
                        handle?.let { preparing.put("handle", it) }
                        ctl.send(preparing)
                    }
                },
                openStream = file.openStream,
            )
        } finally {
            letGo()
        }
        // Bounded, because a manifest is not small: one entry per chunk,
        // each with a hash, so a 600 MB file is hundreds of them. Held
        // for the life of the connection they accumulate one browse at a
        // time on a device that has the least memory to spare. The oldest
        // is dropped instead; a Client that comes back to it gets "no
        // such file" and re-requests, which §5.7 already handles.
        while (transfers.size >= MAX_LIVE_TRANSFERS) {
            val oldest = transfers.keys.minOrNull() ?: break
            transfers.remove(oldest)
        }
        transfers[transferId] = manifest to file
        ctl.send(JSONObject().put("type", "MANIFEST").put("manifest", manifest.toJson()))
        cb.onManifestSent(transferId, manifest.chunkCount)
    }

    /**
     * protocol.md §5.10 — a Client offering a file.
     *
     * Consent first, before anything is read from the message: a Client
     * must not be able to learn whether a name is taken in a directory it
     * was never allowed to write to.
     */
    private fun handlePut(msg: JSONObject) {
        val target = source.writable(msg.optString("handle"))
        if (target == null) {
            // The same answer for "not a handle", "not a directory" and
            // "not writable" — they must not be distinguishable.
            ctl.send(err("that is not somewhere this Depot accepts files"))
            return
        }

        val name = try {
            validUploadName(msg.optString("name"))
        } catch (e: Exception) {
            ctl.send(err(e.message ?: "that name cannot be used"))
            return
        }

        val size = msg.optLong("size", -1L)
        val chunksJson = msg.optJSONArray("chunks")
        val fileHash = msg.optString("fileHash")
        if (size < 0 || chunksJson == null || fileHash.isEmpty()) {
            ctl.send(err("the manifest is incomplete"))
            return
        }
        if (size > MAX_UPLOAD_BYTES) {
            ctl.send(err("that file is larger than this Depot will accept"))
            return
        }
        // The real limit now that nothing is held in memory: room to
        // gather the file and then publish it, which can briefly mean two
        // copies. Checked up front so a Client is told before it sends a
        // byte, rather than after the disk fills.
        val scratch = java.io.File(System.getProperty("java.io.tmpdir") ?: ".")
        if (scratch.usableSpace < size * 2 + UPLOAD_HEADROOM_BYTES) {
            ctl.send(err("this phone does not have room for that file"))
            return
        }
        if (chunksJson.length() != msg.optInt("chunkCount", -1)) {
            ctl.send(err("the manifest's chunk count does not match its list"))
            return
        }

        // The chunks must tile the file exactly. Anything else
        // reassembles into something that is not the file, and only the
        // whole-file hash would notice — after the whole transfer.
        val wanted = ArrayList<ChunkInfo>(chunksJson.length())
        var offset = 0L
        for (i in 0 until chunksJson.length()) {
            val o = chunksJson.optJSONObject(i) ?: return ctl.send(err("chunk $i is malformed"))
            val length = o.optInt("length", -1)
            val hash = o.optString("hash")
            if (length <= 0 || hash.isEmpty() || o.optInt("index", -1) != i || o.optLong("offset", -1L) != offset) {
                ctl.send(err("chunk $i does not follow the one before it"))
                return
            }
            if (length > ourMaxChunkSize) {
                ctl.send(err("chunk $i is larger than CAPS agreed"))
                return
            }
            wanted += ChunkInfo(i, offset, length, hash)
            offset += length
        }
        if (offset != size) {
            ctl.send(err("the chunks cover $offset bytes but the manifest claims $size"))
            return
        }

        // Reserved before a byte arrives, so two uploads racing for one
        // name cannot both believe they have it.
        val reserved = try {
            target.reserve(name)
        } catch (e: Exception) {
            ctl.send(err(e.message ?: "could not create that file"))
            return
        }

        val uploadId = nextUploadId.getAndIncrement()
        val part = try {
            java.io.File.createTempFile("depot-upload-", ".part")
        } catch (e: Exception) {
            runCatching { target.abandon(reserved) }
            ctl.send(err("could not make room for that file"))
            return
        }
        uploads[uploadId] = Upload(wanted, fileHash, target, reserved, size, part, hold())
        touchUpload(uploadId)
        cb.onUploadStarted(reserved, wanted.size)

        val need = org.json.JSONArray()
        for (c in wanted) need.put(c.index)
        ctl.send(JSONObject().put("type", "PUT_OK").put("uploadId", uploadId).put("need", need))
        if (wanted.isEmpty()) finishUpload(uploadId)
    }

    /** §5.8 — the Client wants a transfer held, or let go on. */
    private fun onPause(msg: JSONObject) {
        val hold = msg.optBoolean("paused")
        if (msg.has("transferId")) {
            val id = msg.optInt("transferId", -1)
            if (!hold) paused.remove(id) else if (transfers.containsKey(id)) paused.add(id)
        }
        if (msg.has("uploadId")) {
            val id = msg.optInt("uploadId", -1)
            uploads[id]?.paused = hold
            touchUpload(id)
        }
    }

    /** §5.8 — the Client no longer wants a transfer. */
    private fun onCancel(msg: JSONObject) {
        val id = msg.optInt("transferId", -1)
        if (transfers.containsKey(id)) cancelled.add(id)
        // Said by the Client, so there is nothing to tell it back.
        if (msg.has("uploadId")) abandonUpload(msg.optInt("uploadId", -1), "cancelled", tell = false)
    }

    /** Restarts the window; an upload that stops arriving is abandoned. */
    private fun touchUpload(uploadId: Int) {
        val upload = uploads[uploadId] ?: return
        upload.stall?.cancel()
        if (upload.paused) return
        upload.stall = scope.launch {
            kotlinx.coroutines.delay(uploadStallMs)
            abandonUpload(uploadId, "nothing arrived for ${uploadStallMs / 1000}s")
        }
    }

    /**
     * Gives up on an upload and hands its name back.
     *
     * Every way out of an upload other than PUT_DONE comes through here,
     * so there is one place that remembers the reservation has to be
     * released — which is the thing that was missing.
     */
    private fun abandonUpload(uploadId: Int, why: String, tell: Boolean = true) {
        val upload = uploads.remove(uploadId) ?: return
        upload.stall?.cancel()
        upload.discard()
        runCatching { upload.target.abandon(upload.reserved) }
        if (tell) {
            runCatching { ctl.send(err(why)) }
            cb.onError(why)
        }
        cb.onUploadFailed(upload.reserved, why)
    }

    /** Verified whole before it is published — never a plausible partial. */
    private fun finishUpload(uploadId: Int) {
        val upload = uploads[uploadId] ?: return
        upload.stall?.cancel()
        uploads.remove(uploadId)

        fun fail(why: String) {
            upload.discard()
            runCatching { upload.target.abandon(upload.reserved) }
            cb.onUploadFailed(upload.reserved, why)
            ctl.send(err(why))
        }

        if (upload.outstanding.isNotEmpty()) {
            fail("chunk ${upload.outstanding.min()} never arrived")
            return
        }
        runCatching { upload.out.close() }

        // Read back from disk for the whole-file hash: what is checked is
        // what will be published, not what was believed to have been
        // written.
        val actual = try {
            upload.part.inputStream().use { hashStream(it) }
        } catch (e: Exception) {
            fail("could not read the file back: ${e.message}")
            return
        }
        if (actual != upload.fileHash) {
            fail("the whole-file hash did not match; nothing was written")
            return
        }

        val where = try {
            upload.target.store(upload.reserved, upload.part)
        } catch (e: Exception) {
            fail(e.message ?: "could not write the file")
            return
        }
        upload.discard()
        ctl.send(
            JSONObject().put("type", "PUT_DONE").put("uploadId", uploadId).put("name", upload.reserved),
        )
        cb.onUploadStored(upload.reserved, upload.size, upload.target.label, where)
    }

    /**
     * A chunk of an upload. Verified as it arrives, so a corrupt one is
     * dropped rather than written and discovered at the end.
     */
    private fun onUploadChunk(raw: ByteArray) {
        val decoded = try {
            decodeChunkFrame(keys.kC2D, Direction.CLIENT_TO_DEPOT, raw)
        } catch (_: Exception) {
            return // no legitimate sender produces a frame we cannot open
        }
        val upload = uploads[decoded.transferId] ?: return
        if (!upload.outstanding.contains(decoded.chunkIndex)) return
        val info = upload.chunks.getOrNull(decoded.chunkIndex) ?: return

        val plaintext = try {
            if (decoded.compressed) decompress(decoded.plaintext, info.length) else decoded.plaintext
        } catch (_: Exception) {
            return
        }
        if (hashBytes(plaintext) != info.hash) return

        // Written where it belongs in the file, not kept. One chunk's worth
        // of memory whatever the size of the upload.
        try {
            synchronized(upload) {
                upload.out.seek(info.offset)
                upload.out.write(plaintext)
            }
        } catch (_: Exception) {
            abandonUpload(decoded.transferId, "could not write chunk ${decoded.chunkIndex} to storage")
            return
        }
        upload.outstanding.remove(decoded.chunkIndex)
        val received = upload.received.addAndGet(info.length.toLong())
        val now = System.currentTimeMillis()
        if (now - upload.shownAt >= PROGRESS_EVERY_MS) {
            upload.shownAt = now
            cb.onUploadProgress(upload.reserved, received, upload.size)
        }
        // Something arrived, so the Client is still there.
        touchUpload(decoded.transferId)
        if (upload.outstanding.isEmpty()) finishUpload(decoded.transferId)
    }

    /**
     * protocol.md §5.10 rule 3. Not the security boundary — the
     * destination is a handle this Depot minted, so there is no path to
     * escape from — but a display name carrying a separator is confusing
     * and may be read as a path by something that is not this protocol.
     */
    private fun validUploadName(name: String): String {
        require(name.isNotEmpty()) { "the name is empty" }
        require(name.length <= 255) { "the name is longer than any filesystem will take" }
        require(!name.contains('/') && !name.contains('\\')) { "\"$name\" looks like a path, not a name" }
        require(!name.startsWith(".")) { "\"$name\" starts with a dot" }
        require(name.none { it.code < 0x20 || it.code == 0x7f }) { "the name contains control characters" }
        return name
    }

    private fun err(message: String) = JSONObject().put("type", "ERROR").put("message", message)

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun handleNeed(msg: JSONObject) {
        val transferId = msg.optInt("transferId", -1)
        val entry = transfers[transferId] ?: return
        val (manifest, file) = entry
        val indices = msg.optJSONArray("indices") ?: return

        // Sorted, so the file is read in one forward pass. A Client may
        // ask in any order — a resumed transfer often does — and seeking
        // backwards on a content-provider stream is not something to rely
        // on.
        val wanted = (0 until indices.length())
            .map { indices.getInt(it) }
            .filter { it in manifest.chunks.indices }
            .distinct()
            .sorted()

        var bytesSent = 0L
        var waitedNanos = 0L
        var lastShownAt = 0L
        var letGo = hold()
        cb.onServing(file.name, manifest.size)
        try {
            coroutineScope {
                // Getting pieces ready is a job of its own, so that the
                // next is waiting whenever the channel has room. Done in
                // turn, the link sat idle while each was read and sealed.
                val ready = produce(Dispatchers.Default, capacity = PIECES_AHEAD) {
                    file.openStream().use { stream ->
                        var position = 0L
                        for (index in wanted) {
                            val info = manifest.chunks[index]
                            val plaintext = ByteArray(info.length)
                            withContext(Dispatchers.IO) {
                                skipTo(stream, position, info.offset)
                                readFully(stream, plaintext)
                            }
                            position = info.offset + info.length
                            send(ReadyPiece(index, info.length, seal(transferId, index, plaintext)))
                        }
                    }
                }

                for (piece in ready) {
                    if (transferId in paused) {
                        // Nothing to stay awake for until it goes on. A
                        // Client that leaves meanwhile closes the channel,
                        // and the send below then says so.
                        letGo()
                        while (
                            transferId in paused && transferId !in cancelled &&
                            channels.data.state() == DataChannel.State.OPEN
                        ) {
                            delay(100)
                        }
                        letGo = hold()
                    }
                    if (transferId in cancelled) {
                        // Stops the reading ahead too, which would
                        // otherwise wait for ever to hand over its next.
                        ready.cancel()
                        break
                    }
                    val readyAt = System.nanoTime()
                    awaitDrain()
                    waitedNanos += System.nanoTime() - readyAt
                    // libwebrtc says no by returning false, not by raising.
                    // Ignoring that let an oversized or refused frame vanish
                    // and the transfer stop at whatever percentage it had
                    // reached, with nothing on either screen to say why.
                    // Raised here, handle() tells both.
                    check(channels.data.send(DataChannel.Buffer(ByteBuffer.wrap(piece.frame), true))) {
                        "the data channel refused a ${piece.frame.size} byte frame"
                    }
                    bytesSent += piece.length
                    val now = System.currentTimeMillis()
                    if (now - lastShownAt >= PROGRESS_EVERY_MS || piece.index == wanted.last()) {
                        lastShownAt = now
                        cb.onChunkSent(piece.index, manifest.chunkCount, bytesSent, manifest.size)
                    }
                }
            }
        } finally {
            paused.remove(transferId)
            letGo()
            cb.onServed()
        }
        if (cancelled.remove(transferId)) return
        // How long this phone stood waiting for room is what tells a slow
        // connection from a slow phone.
        ctl.send(
            JSONObject()
                .put("type", "SENT")
                .put("transferId", transferId)
                .put("waitingMs", waitedNanos / 1_000_000),
        )
    }

    private class ReadyPiece(val index: Int, val length: Int, val frame: ByteArray)

    /** One piece as it goes on the wire: packed if that helps, then encrypted. */
    private fun seal(transferId: Int, index: Int, plaintext: ByteArray): ByteArray {
        val packed = if (shouldCompress(plaintext)) compress(plaintext) else null
        // Only worth it if it actually got smaller.
        val compressed = packed != null && packed.size < plaintext.size
        return encodeChunkFrame(
            keys.kD2C,
            Direction.DEPOT_TO_CLIENT,
            EncodedChunk(transferId, index, if (compressed) packed!! else plaintext, compressed),
        )
    }

    /**
     * Forward-only positioning. InputStream.skip() is allowed to skip
     * fewer bytes than asked — or none at all — so a short skip falls back
     * to reading and discarding rather than silently leaving the stream in
     * the wrong place, which would corrupt every chunk after it.
     */
    private fun skipTo(stream: InputStream, from: Long, target: Long) {
        // Allocated per call rather than shared across the class: two
        // transfers run in two coroutines, and one buffer between them
        // would have each reading the other's bytes.
        val scratch = ByteArray(8 * 1024)
        var position = from
        while (position < target) {
            val remaining = target - position
            val skipped = stream.skip(remaining)
            if (skipped > 0) {
                position += skipped
                continue
            }
            val read = stream.read(scratch, 0, minOf(scratch.size.toLong(), remaining).toInt())
            if (read < 0) throw IllegalStateException("file ended before offset $target")
            position += read
        }
    }

    /** read() may return short; a partly filled chunk would fail its hash. */
    private fun readFully(stream: InputStream, into: ByteArray) {
        var filled = 0
        while (filled < into.size) {
            val read = stream.read(into, filled, into.size - filled)
            if (read < 0) throw IllegalStateException("file ended mid-chunk")
            filled += read
        }
    }

    private suspend fun awaitDrain() {
        if (channels.data.bufferedAmount() < BUFFER_HIGH_WATER) return
        while (channels.data.bufferedAmount() > BUFFER_LOW_WATER) {
            // A closed channel never drains; the send after this says so.
            if (channels.data.state() != DataChannel.State.OPEN) return
            delay(5)
        }
    }

    /**
     * protocol.md §5.9 — this Client is looking at a listing that is no
     * longer true. Best effort: one that misses the notice is stale, not
     * broken, and re-listing at any point puts it right.
     */
    fun notifySharedChanged() {
        runCatching { ctl.send(JSONObject().put("type", "SHARED_CHANGED")) }
    }

    fun stop() {
        sampler?.cancel()
        sampler = null
        transfers.clear()
        // Half-received uploads are dropped rather than written: §5.10
        // publishes nothing it has not verified whole. Their reserved
        // names go back too, or the session leaves an empty file behind
        // for every upload that was in flight when it ended.
        for (entry in uploads.values) {
            entry.stall?.cancel()
            entry.discard()
            runCatching { entry.target.abandon(entry.reserved) }
            cb.onUploadFailed(entry.reserved, "the connection closed")
        }
        uploads.clear()
        runCatching { channels.data.unregisterObserver() }
        runCatching { channels.ctl.unregisterObserver() }
    }

    private companion object {
        /**
         * How many manifests to keep answerable at once. Resumption needs
         * the current one; several in flight is already unusual.
         */
        const val MAX_LIVE_TRANSFERS = 8

        /**
         * The ceiling on a single upload. It is held whole in memory to
         * be hashed before it is written, which is what "verify before
         * publishing" costs on a device with this little to spare.
         */
        /**
         * A sanity bound, not the working limit. Free space is what
         * actually decides, and is checked per upload; this only stops
         * an absurd claim in a manifest from being taken seriously.
         */
        const val MAX_UPLOAD_BYTES = 64L * 1024 * 1024 * 1024

        /** Left free on top of the upload itself, for everything else on the phone. */
        const val UPLOAD_HEADROOM_BYTES = 256L * 1024 * 1024
    }
}
