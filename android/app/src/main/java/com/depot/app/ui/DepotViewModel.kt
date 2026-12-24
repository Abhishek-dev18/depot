package com.depot.app.ui

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.depot.app.pairing.DepotPairingCallbacks
import com.depot.app.pairing.QrPayload
import com.depot.app.pairing.runDepotPairing
import com.depot.app.service.DepotService
import com.depot.app.service.DepotSession
import com.depot.app.service.OfferedSummary
import com.depot.app.service.ReceivedFile
import com.depot.app.transport.Network
import com.depot.app.transport.NetworkPreference
import com.depot.app.transport.NetworkState
import com.depot.app.storage.DeviceRecord
import com.depot.app.storage.DeviceStore
import com.depot.app.storage.Grant
import com.depot.app.storage.GrantStore
import com.depot.app.storage.OfferStore
import com.depot.app.storage.Settings
import com.depot.app.storage.TurnSettings
import com.depot.app.transport.ConnectionType
import com.depot.app.transport.OfferedFile
import com.depot.app.transport.grantStats
import com.depot.app.ui.components.formatBytes
import com.depot.app.ui.theme.ThemePreference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * One granted folder, with the figures the ACCESS screen puts under its
 * name. The counts are absent until they have been read off the provider,
 * which is a disk query and does not belong on the main thread.
 */
data class GrantView(val grant: Grant, val files: Int? = null, val bytes: Long? = null) {
    fun summary(): String = when {
        !grant.enabled -> "NOT SHARED"
        files == null -> "READING…"
        else -> "$files FILES · ${formatBytes(bytes ?: 0L)}"
    }
}

/** Everything the interface draws, in one place. */
data class DepotUiState(
    // The link flow.
    val payload: String = "",
    val linking: Boolean = false,
    val sas: String? = null,
    val justPaired: DeviceRecord? = null,
    val linkStatus: String? = null,
    val error: String? = null,

    // What is linked.
    val devices: List<DeviceRecord> = emptyList(),

    // What is shared.
    val grants: List<GrantView> = emptyList(),

    // The terminal.
    val signalUrl: String = "",
    val turn: TurnSettings = TurnSettings(),
    val listeningAs: String? = null,
    val listeningSince: Long? = null,
    val connected: Map<String, ConnectionType> = emptyMap(),
    val connectionType: ConnectionType? = null,
    val progressIndex: Int = 0,
    val progressTotal: Int = 0,
    val bytesSent: Long = 0,
    val bytesTotal: Long = 0,
    val movedToday: Long = 0,
    val offeredFiles: List<OfferedSummary> = emptyList(),
    val receivedFiles: List<ReceivedFile> = emptyList(),
    val receiving: String? = null,
    val receivingFraction: Float = 0f,
    val sending: String? = null,
    val sendingSince: Long = 0,
    /** What this phone is connected by, and whether bytes cost money. */
    val network: NetworkState = NetworkState.Unknown,
    val networkPreference: NetworkPreference = NetworkPreference.AUTO,
    val themePreference: ThemePreference = ThemePreference.SYSTEM,
    val log: List<String> = emptyList(),
)

class DepotViewModel(app: Application) : AndroidViewModel(app) {

    private val _state = MutableStateFlow(
        DepotUiState(
            signalUrl = Settings.signalUrl(app),
            turn = Settings.turn(app),
            themePreference = Settings.theme(app),
        ),
    )
    val state: StateFlow<DepotUiState> = _state.asStateFlow()

    /** Set while the SAS is on screen; one of these releases the flow. */
    private var approve: (() -> Unit)? = null
    private var reject: (() -> Unit)? = null

    /**
     * Bumped whenever a link attempt is abandoned. A pairing coroutine
     * that finishes after the user walked away belongs to an older
     * generation, and its callbacks are dropped rather than reopening a
     * sheet on a screen that has moved on.
     */
    private var linkGeneration = 0

    /** The link flow writes its own log; the listening session owns the rest. */
    private var linkLog: List<String> = emptyList()

    init {
        refreshDevices()
        refreshGrants()
        observeSession()
        // What earlier runs received is still on disk; without this the
        // list would look empty until something new arrived.
        DepotSession.loadInbox(getApplication())
        viewModelScope.launch(Dispatchers.IO) {
            DepotSession.restoreOffers(getApplication())
            checkWritableGrants()
        }
        refreshNetwork()
    }

    /**
     * Re-reads the connection.
     *
     * Called when the screen appears and when the preference changes
     * rather than watched continuously: this is shown to the user and
     * read again whenever CAPS goes out, so a callback for every network
     * event would buy nothing but wakeups.
     */
    fun refreshNetwork() {
        val app = getApplication<Application>()
        val preference = Settings.network(app)
        _state.update {
            it.copy(
                network = Network.effective(app, preference),
                networkPreference = preference,
            )
        }
    }

    /**
     * Says where a saved file went, or that it did not.
     *
     * The row stays either way — KEEP copies out, it does not move — so
     * what this changes is only the account of what happened.
     */
    fun onSavedReceived(file: ReceivedFile, savedAs: String?) {
        DepotSession.noteSaved(file.name, savedAs)
    }

    fun onRemoveReceived(file: ReceivedFile) {
        DepotSession.removeReceived(getApplication(), file)
    }

    fun onClearReceived() {
        DepotSession.clearReceived(getApplication())
    }

    fun onThemePreference(preference: ThemePreference) {
        Settings.setTheme(getApplication(), preference)
        _state.update { it.copy(themePreference = preference) }
    }

    fun onNetworkPreference(preference: NetworkPreference) {
        Settings.setNetwork(getApplication(), preference)
        refreshNetwork()
    }

    /**
     * Mirrors DepotSession's process-scoped state into this screen's, so
     * the UI picks up a session that started before this Activity existed
     * — after a rotation, or after the user came back from elsewhere.
     */
    private fun observeSession() {
        viewModelScope.launch {
            DepotSession.state.collect { session ->
                _state.update {
                    it.copy(
                        listeningAs = session.listeningAs,
                        listeningSince = session.listeningSince,
                        connected = session.connected,
                        connectionType = session.connectionType,
                        progressIndex = session.progressIndex,
                        progressTotal = session.progressTotal,
                        bytesSent = session.bytesSent,
                        bytesTotal = session.bytesTotal,
                        movedToday = session.movedToday,
                        offeredFiles = session.offeredFiles,
                        receivedFiles = session.receivedFiles,
                        receiving = session.receiving,
                        receivingFraction = session.receivingFraction,
                        sending = session.sending,
                        sendingSince = session.sendingSince,
                        log = linkLog + session.log,
                        error = it.error ?: session.error,
                    )
                }
            }
        }
    }

    /** Devices outlive the process, so the list comes from storage. */
    private fun refreshDevices() {
        viewModelScope.launch(Dispatchers.IO) {
            val devices = DeviceStore.list(getApplication())
            _state.update { it.copy(devices = devices) }
        }
    }

    /**
     * The grants, then their figures. Two passes deliberately: the list is
     * a preference read and returns at once, while counting a photo
     * library's contents is a content-provider query that can take a
     * noticeable moment, and the screen should not be blank until it
     * finishes.
     */
    private fun refreshGrants() {
        viewModelScope.launch(Dispatchers.IO) {
            val grants = GrantStore.list(getApplication())
            _state.update { it.copy(grants = grants.map { g -> GrantView(g) }) }

            val measured = grants.map { g ->
                val stats = runCatching { grantStats(getApplication(), Uri.parse(g.treeUri)) }.getOrNull()
                GrantView(g, stats?.files, stats?.bytes)
            }
            _state.update { it.copy(grants = measured) }
        }
    }

    /**
     * Takes a persistable read permission on the folder the user picked.
     * Without it the grant would survive in preferences but stop working
     * at the next reboot, which is the worst of both: a list that says a
     * folder is shared and a Client that cannot see it.
     */
    fun onFolderGranted(uri: Uri) {
        viewModelScope.launch(Dispatchers.IO) {
            try {
                // Writing too, though nothing is written unless the user
                // turns that on: this is the only moment Android lets it be
                // kept. Without it, a folder set to accept files stopped
                // accepting them at the next restart.
                if (!keepPermission(uri, READ_AND_WRITE)) {
                    getApplication<Application>().contentResolver
                        .takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                GrantStore.add(
                    getApplication(),
                    Grant(
                        treeUri = uri.toString(),
                        label = folderLabel(uri),
                        enabled = true,
                        addedAt = System.currentTimeMillis(),
                    ),
                )
                DepotSession.notifySharedChanged()
                refreshGrants()
            } catch (e: Exception) {
                _state.update { it.copy(error = e.message ?: e.toString()) }
            }
        }
    }

    private fun keepPermission(uri: Uri, flags: Int): Boolean = runCatching {
        getApplication<Application>().contentResolver.takePersistableUriPermission(uri, flags)
    }.isSuccess

    /**
     * Folders set to accept files before writing permission was kept. It
     * can still be kept if the phone has not restarted since; if it has,
     * the switch goes off, rather than staying on and refusing every file.
     */
    private fun checkWritableGrants() {
        val stale = GrantStore.list(getApplication())
            .filter { it.writable && !canWrite(GrantView(it)) }
            .filterNot { keepPermission(Uri.parse(it.treeUri), READ_AND_WRITE) }
        if (stale.isEmpty()) return
        for (grant in stale) GrantStore.setWritable(getApplication(), grant.treeUri, false)
        DepotSession.notifySharedChanged()
        refreshGrants()
    }

    private fun canWrite(view: GrantView): Boolean =
        getApplication<Application>().contentResolver.persistedUriPermissions
            .any { it.isWritePermission && it.uri.toString() == view.grant.treeUri }

    /** The trailing path segment of a tree URI is the folder's own name. */
    private fun folderLabel(uri: Uri): String {
        val id = runCatching { DocumentsContract.getTreeDocumentId(uri) }.getOrNull()
            ?: return uri.lastPathSegment ?: "Folder"
        return id.substringAfterLast(':').substringAfterLast('/').ifBlank { id }
    }

    fun onToggleGrant(view: GrantView, enabled: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            GrantStore.setEnabled(getApplication(), view.grant.treeUri, enabled)
            DepotSession.notifySharedChanged()
            refreshGrants()
        }
    }

    /**
     * protocol.md §5.10. A separate decision from sharing, and the one
     * that lets a paired device write. Connected Clients are told, so a
     * folder that just became writable starts offering the control
     * without anyone reloading anything.
     */
    fun onToggleGrantWritable(view: GrantView, writable: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            // One shared before writing was kept has to be picked again.
            if (writable && !canWrite(view) && !keepPermission(Uri.parse(view.grant.treeUri), READ_AND_WRITE)) {
                _state.update {
                    it.copy(
                        error = "Android has not given Depot lasting permission to save into " +
                            "${view.grant.label}. Tap Share a folder, choose it again, then turn this on.",
                    )
                }
                return@launch
            }
            GrantStore.setWritable(getApplication(), view.grant.treeUri, writable)
            DepotSession.notifySharedChanged()
            refreshGrants()
        }
    }

    fun onForgetGrant(view: GrantView) {
        viewModelScope.launch(Dispatchers.IO) {
            GrantStore.remove(getApplication(), view.grant.treeUri)
            // Hand the permission back too. Leaving it held would keep the
            // app able to read a folder the user has just said it should
            // not, which is exactly the thing the ACCESS screen promises.
            runCatching {
                getApplication<Application>().contentResolver.releasePersistableUriPermission(
                    Uri.parse(view.grant.treeUri),
                    if (canWrite(view)) READ_AND_WRITE else Intent.FLAG_GRANT_READ_URI_PERMISSION,
                )
            }
            DepotSession.notifySharedChanged()
            refreshGrants()
        }
    }

    fun onPayloadChange(value: String) = _state.update { it.copy(payload = value) }

    /**
     * A scan goes straight into linking. Dropping the payload into a text
     * field and waiting for a second tap would just be an extra step on
     * the path §3.1 actually intends people to use.
     */
    fun onQrScanned(payload: String) {
        _state.update { it.copy(payload = payload) }
        link()
    }

    fun onSignalUrlChange(value: String) {
        _state.update { it.copy(signalUrl = value) }
        Settings.setSignalUrl(getApplication(), value)
    }

    fun onTurnChange(turn: TurnSettings) {
        _state.update { it.copy(turn = turn) }
        Settings.setTurn(getApplication(), turn)
    }

    /** Stops offering one file, leaving the others alone. */
    fun onRemoveOfferedFile(file: OfferedSummary) {
        viewModelScope.launch(Dispatchers.IO) {
            DepotSession.removeOfferedFile(getApplication(), file.name, file.size)
        }
    }

    /**
     * Adds every file the picker returned.
     *
     * One that cannot be read does not stop the rest: picking five and
     * getting none because the third was on a disconnected provider is
     * the worst of the available behaviours.
     */
    fun onFilesSelected(uris: List<Uri>) {
        if (uris.isEmpty()) return
        viewModelScope.launch(Dispatchers.IO) {
            val loaded = ArrayList<OfferedFile>(uris.size)
            val failures = ArrayList<String>()
            for (uri in uris) {
                try {
                    loaded += OfferStore.take(getApplication(), uri)
                } catch (e: Exception) {
                    failures += e.message ?: e.toString()
                }
            }
            if (loaded.isNotEmpty()) DepotSession.addOfferedFiles(getApplication(), loaded)
            for (message in failures) DepotSession.reportError(message)
        }
    }

    /**
     * protocol.md §4. Runs inside a foreground service rather than here:
     * a Depot that stops being reachable when the user switches apps is
     * not a file server.
     */
    fun toggleListening() {
        val app = getApplication<Application>()
        if (DepotSession.isListening) {
            DepotService.stop(app)
            return
        }
        val url = _state.value.signalUrl.ifBlank { null } ?: run {
            _state.update { it.copy(error = "Link a browser first. Scanning its code tells Depot where to connect.") }
            return
        }
        DepotService.start(app, url)
    }

    fun onApprove() {
        approve?.invoke()
        clearSasHandlers()
    }

    /**
     * The user says the digits do not match. Nothing is written and no
     * credential is issued; the Client stays exactly as unknown as it was.
     */
    fun onReject() {
        reject?.invoke()
        clearSasHandlers()
    }

    private fun clearSasHandlers() {
        approve = null
        reject = null
        _state.update { it.copy(sas = null) }
    }

    /** Walk away from a link attempt that has not settled. */
    fun cancelLink() {
        linkGeneration++
        reject?.invoke()
        approve = null
        reject = null
        linkLog = emptyList()
        _state.update {
            it.copy(linking = false, sas = null, payload = "", linkStatus = null, error = null)
        }
    }

    fun onRename(device: DeviceRecord, label: String) {
        viewModelScope.launch(Dispatchers.IO) {
            DeviceStore.rename(getApplication(), device.clientIdentityPub, label)
            refreshDevices()
        }
    }

    fun onRevoke(device: DeviceRecord) {
        viewModelScope.launch(Dispatchers.IO) {
            DeviceStore.revoke(getApplication(), device.clientIdentityPub)
            // The store is what enforces §6 at the next handshake; telling
            // Signal is what stops routing to a device that is connected
            // right now. Both, or a revoked laptop keeps its channel.
            DepotSession.revoke(device.clientIdentityPub)
            refreshDevices()
        }
    }

    /**
     * Removes the record altogether. Offered only once a device is already
     * revoked, so losing it from the list is a second, deliberate step
     * rather than a mis-tap on a device that still works.
     */
    fun onForgetDevice(device: DeviceRecord) {
        viewModelScope.launch(Dispatchers.IO) {
            DeviceStore.forget(getApplication(), device.clientIdentityPub)
            refreshDevices()
        }
    }

    fun dismissResult() {
        DepotSession.dismissError()
        _state.update { it.copy(justPaired = null, error = null, linkStatus = null) }
    }

    fun link() {
        if (_state.value.linking) return
        val generation = ++linkGeneration
        linkLog = emptyList()
        _state.update {
            it.copy(linking = true, error = null, sas = null, justPaired = null, linkStatus = null)
        }

        // The QR names the Signal server, so listening later does not need
        // it typed in by hand.
        runCatching { QrPayload.parse(_state.value.payload) }
            .onSuccess { qr -> onSignalUrlChange(qr.signalUrl) }

        viewModelScope.launch(Dispatchers.IO) {
            runDepotPairing(
                context = getApplication(),
                qrPayloadRaw = _state.value.payload,
                cb = object : DepotPairingCallbacks {
                    private fun current() = generation == linkGeneration

                    override fun onStatus(status: String) {
                        linkLog = linkLog + status
                        _state.update {
                            it.copy(
                                linkStatus = if (current()) status else it.linkStatus,
                                log = linkLog + DepotSession.state.value.log,
                            )
                        }
                    }

                    override fun onSas(sas: String, approve: () -> Unit, reject: () -> Unit) {
                        if (!current()) {
                            reject()
                            return
                        }
                        this@DepotViewModel.approve = approve
                        this@DepotViewModel.reject = reject
                        _state.update { it.copy(sas = sas) }
                    }

                    override fun onPaired(device: DeviceRecord) {
                        refreshDevices()
                        if (!current()) return
                        // The payload is single-use; leaving it on screen
                        // only invites a retry that fails as expired.
                        _state.update {
                            it.copy(linking = false, sas = null, justPaired = device, payload = "")
                        }
                    }

                    override fun onError(message: String) {
                        if (!current()) return
                        _state.update { it.copy(linking = false, sas = null, error = message) }
                    }
                },
            )
        }
    }

    private companion object {
        const val READ_AND_WRITE = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    }
}
