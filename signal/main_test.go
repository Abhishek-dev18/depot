package main

import (
	"crypto/ed25519"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func testServer(t *testing.T, hub *Hub) (*httptest.Server, string) {
	t.Helper()
	// The Cloudflare relay (cloudflare/) has to behave as this one does,
	// so the same tests can be pointed at a copy of it.
	if url := os.Getenv("DEPOT_RELAY_URL"); url != "" {
		return httptest.NewServer(http.NotFoundHandler()), url
	}
	mux := http.NewServeMux()
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	// Discard rather than t.Log: connection goroutines outlive the test
	// body, and t.Log after the test returns is itself a data race.
	logger := log.New(logDiscard{}, "", 0)
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Fatalf("upgrade: %v", err)
		}
		handleConn(hub, ws, clientIP(r, false), logger)
	})
	srv := httptest.NewServer(mux)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	return srv, wsURL
}

// inProcess marks a test that reaches into the hub, which only works on
// the server in this package.
func inProcess(t *testing.T) {
	t.Helper()
	if os.Getenv("DEPOT_RELAY_URL") != "" {
		t.Skip("inspects the Go hub directly; cloudflare/test covers this there")
	}
}

func dial(t *testing.T, url string) *websocket.Conn {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { ws.Close() })
	return ws
}

func send(t *testing.T, ws *websocket.Conn, e Envelope) {
	t.Helper()
	if err := ws.WriteJSON(e); err != nil {
		t.Fatalf("write: %v", err)
	}
}

func recvEnvelope(t *testing.T, ws *websocket.Conn) Envelope {
	t.Helper()
	ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var e Envelope
	if err := ws.ReadJSON(&e); err != nil {
		t.Fatalf("read: %v", err)
	}
	return e
}

func newHubForTest() *Hub {
	h := NewHub(log.New(logDiscard{}, "", 0))
	return h
}

type logDiscard struct{}

func (logDiscard) Write(p []byte) (int, error) { return len(p), nil }

// --- Pairing flow (protocol.md §3.2) ---

func TestPairingHappyPath(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	client := dial(t, url)
	depot := dial(t, url)

	send(t, client, Envelope{Type: TypeHello, SessionID: "sess-1"})
	if e := recvEnvelope(t, client); e.Type != TypeSessionCreated {
		t.Fatalf("expected session_created, got %+v", e)
	}
	send(t, depot, Envelope{Type: TypeJoin, SessionID: "sess-1"})

	// Both sides get peer_joined.
	if e := recvEnvelope(t, client); e.Type != TypePeerJoined {
		t.Fatalf("client expected peer_joined, got %+v", e)
	}
	if e := recvEnvelope(t, depot); e.Type != TypePeerJoined {
		t.Fatalf("depot expected peer_joined, got %+v", e)
	}

	// Depot -> Client: PAIR_RESPONSE relayed opaquely.
	payload := json.RawMessage(`{"depotEk":"abc","depotIk":"def","sig":"xyz"}`)
	send(t, depot, Envelope{Type: "PAIR_RESPONSE", Payload: payload})
	got := recvEnvelope(t, client)
	if got.Type != "PAIR_RESPONSE" || string(got.Payload) != string(payload) {
		t.Fatalf("unexpected relay: %+v", got)
	}

	// Client -> Depot direction also relays.
	confirmAck := json.RawMessage(`{"ok":true}`)
	send(t, client, Envelope{Type: "ACK", Payload: confirmAck})
	got = recvEnvelope(t, depot)
	if got.Type != "ACK" || string(got.Payload) != string(confirmAck) {
		t.Fatalf("unexpected relay to depot: %+v", got)
	}
}

func TestPairingSessionFull(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	client := dial(t, url)
	depotA := dial(t, url)
	depotB := dial(t, url)

	send(t, client, Envelope{Type: TypeHello, SessionID: "sess-2"})
	recvEnvelope(t, client) // session_created
	send(t, depotA, Envelope{Type: TypeJoin, SessionID: "sess-2"})
	recvEnvelope(t, client) // peer_joined
	recvEnvelope(t, depotA)

	send(t, depotB, Envelope{Type: TypeJoin, SessionID: "sess-2"})
	e := recvEnvelope(t, depotB)
	if e.Type != TypeError || e.Reason != ReasonSessionFull {
		t.Fatalf("expected session_full, got %+v", e)
	}
}

func TestPairingSessionNotFound(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depot := dial(t, url)
	send(t, depot, Envelope{Type: TypeJoin, SessionID: "does-not-exist"})
	e := recvEnvelope(t, depot)
	if e.Type != TypeError || e.Reason != ReasonSessionNotFound {
		t.Fatalf("expected session_not_found, got %+v", e)
	}
}

func TestPairingSessionExpiry(t *testing.T) {
	inProcess(t)
	hub := newHubForTest()
	hub.sessionTTL = 100 * time.Millisecond
	srv, url := testServer(t, hub)
	defer srv.Close()

	client := dial(t, url)
	send(t, client, Envelope{Type: TypeHello, SessionID: "sess-expire"})
	recvEnvelope(t, client) // session_created

	e := recvEnvelope(t, client)
	if e.Type != TypeError || e.Reason != ReasonSessionExpired {
		t.Fatalf("expected session_expired, got %+v", e)
	}
}

func TestPairingPeerLeftOnDisconnect(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	client := dial(t, url)
	depot := dial(t, url)

	send(t, client, Envelope{Type: TypeHello, SessionID: "sess-3"})
	recvEnvelope(t, client) // session_created
	send(t, depot, Envelope{Type: TypeJoin, SessionID: "sess-3"})
	recvEnvelope(t, client)
	recvEnvelope(t, depot)

	depot.Close()

	e := recvEnvelope(t, client)
	if e.Type != TypePeerLeft {
		t.Fatalf("expected peer_left, got %+v", e)
	}
}

func TestRateLimitPairingSessions(t *testing.T) {
	inProcess(t)
	hub := newHubForTest()
	hub.limiter = NewRateLimiter(2, time.Minute)
	srv, url := testServer(t, hub)
	defer srv.Close()

	ok1 := dial(t, url)
	send(t, ok1, Envelope{Type: TypeHello, SessionID: "s1"})
	recvEnvelope(t, ok1) // session_created

	ok2 := dial(t, url)
	send(t, ok2, Envelope{Type: TypeHello, SessionID: "s2"})
	recvEnvelope(t, ok2) // session_created

	blocked := dial(t, url)
	send(t, blocked, Envelope{Type: TypeHello, SessionID: "s3"})
	e := recvEnvelope(t, blocked)
	if e.Type != TypeError || e.Reason != ReasonRateLimited {
		t.Fatalf("expected rate_limited, got %+v", e)
	}
}

// --- Reconnection flow (protocol.md §4) ---

func TestReconnectionHappyPath(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depot := dial(t, url)
	depotID := registerDepot(t, depot)

	client := dial(t, url)
	reconnectPayload := json.RawMessage(`{"credential":"cred","clientEk":"ek"}`)
	send(t, client, Envelope{Type: TypeConnect, DepotID: depotID, ClientID: "client-1", Payload: reconnectPayload})

	incoming := recvEnvelope(t, depot)
	if incoming.Type != TypeIncoming || incoming.ClientID != "client-1" {
		t.Fatalf("expected incoming for client-1, got %+v", incoming)
	}
	if string(incoming.Payload) != string(reconnectPayload) {
		t.Fatalf("payload not forwarded intact: %s", incoming.Payload)
	}

	challenge := json.RawMessage(`{"depotEk":"dek","challengeNonce":"n"}`)
	send(t, depot, Envelope{Type: "CHALLENGE", ClientID: "client-1", Payload: challenge})
	got := recvEnvelope(t, client)
	if got.Type != "CHALLENGE" || string(got.Payload) != string(challenge) {
		t.Fatalf("client did not get challenge: %+v", got)
	}

	response := json.RawMessage(`{"sig":"signature"}`)
	send(t, client, Envelope{Type: "RESPONSE", Payload: response})
	got = recvEnvelope(t, depot)
	if got.Type != "RESPONSE" || got.ClientID != "client-1" || string(got.Payload) != string(response) {
		t.Fatalf("depot did not get tagged response: %+v", got)
	}

	send(t, depot, Envelope{Type: "SESSION_OK", ClientID: "client-1"})
	got = recvEnvelope(t, client)
	if got.Type != "SESSION_OK" {
		t.Fatalf("client did not get session_ok: %+v", got)
	}
}

func TestReconnectionDepotOffline(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	client := dial(t, url)
	send(t, client, Envelope{Type: TypeConnect, DepotID: "ghost", ClientID: "c1"})
	e := recvEnvelope(t, client)
	if e.Type != TypeError || e.Reason != ReasonDepotOffline {
		t.Fatalf("expected depot_offline, got %+v", e)
	}
}

func TestRevocationBlocksFutureConnect(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depot := dial(t, url)
	depotID := registerDepot(t, depot)

	send(t, depot, Envelope{Type: TypeRevoke, ClientID: "bad-client"})

	client := dial(t, url)
	send(t, client, Envelope{Type: TypeConnect, DepotID: depotID, ClientID: "bad-client"})
	e := recvEnvelope(t, client)
	if e.Type != TypeError || e.Reason != ReasonClientRevoked {
		t.Fatalf("expected client_revoked, got %+v", e)
	}
}

func TestRevocationClosesActiveRoute(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depot := dial(t, url)
	depotID := registerDepot(t, depot)

	client := dial(t, url)
	send(t, client, Envelope{Type: TypeConnect, DepotID: depotID, ClientID: "live-client"})
	recvEnvelope(t, depot) // incoming

	send(t, depot, Envelope{Type: TypeRevoke, ClientID: "live-client"})
	e := recvEnvelope(t, client)
	if e.Type != TypeError || e.Reason != ReasonClientRevoked {
		t.Fatalf("expected client_revoked on active route, got %+v", e)
	}
}

func TestDepotGoingOfflineNotifiesActiveClients(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depot := dial(t, url)
	depotID := registerDepot(t, depot)

	client := dial(t, url)
	send(t, client, Envelope{Type: TypeConnect, DepotID: depotID, ClientID: "c1"})
	recvEnvelope(t, depot)

	depot.Close()

	e := recvEnvelope(t, client)
	if e.Type != TypeError || e.Reason != ReasonDepotOffline {
		t.Fatalf("expected depot_offline, got %+v", e)
	}
}

func TestBadEnvelope(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	ws := dial(t, url)
	if err := ws.WriteMessage(websocket.TextMessage, []byte("not json")); err != nil {
		t.Fatalf("write: %v", err)
	}
	e := recvEnvelope(t, ws)
	if e.Type != TypeError || e.Reason != ReasonBadEnvelope {
		t.Fatalf("expected bad_envelope, got %+v", e)
	}
}

// A Depot identity re-registering from fresh connections rewrites
// presence.hub in place while reconnecting clients relay through it. Run
// under -race: reading that field outside the hub mutex is a data race.
func TestConcurrentRegisterDuringRelay(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	_, priv, _ := ed25519.GenerateKey(nil)
	depotID := idOf(priv)
	drain := func(ws *websocket.Conn) {
		go func() {
			for {
				if _, _, err := ws.ReadMessage(); err != nil {
					return
				}
			}
		}()
	}

	// Anchor registration keeps the presence alive throughout.
	anchor := dial(t, url)
	registerAs(t, anchor, depotID, priv)
	drain(anchor)

	var wg sync.WaitGroup
	stop := make(chan struct{})

	wg.Add(1)
	go func() {
		defer wg.Done()
		// Held open, not closed each iteration: a live superseded
		// connection is exactly what makes presence.hub get rewritten
		// in place rather than the whole presence being torn down.
		var held []*websocket.Conn
		defer func() {
			for _, ws := range held {
				ws.Close()
			}
		}()
		for {
			select {
			case <-stop:
				return
			default:
			}
			ws, _, err := websocket.DefaultDialer.Dial(url, nil)
			if err != nil {
				return
			}
			held = append(held, ws)
			_ = tryRegister(ws, depotID, priv)
			drain(ws)
			time.Sleep(time.Millisecond)
		}
	}()

	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				ws, _, err := websocket.DefaultDialer.Dial(url, nil)
				if err != nil {
					return
				}
				_ = ws.WriteJSON(Envelope{Type: TypeConnect, DepotID: depotID, ClientID: "c"})
				for j := 0; j < 10; j++ {
					_ = ws.WriteJSON(Envelope{Type: "RESPONSE"})
				}
				ws.Close()
			}
		}()
	}

	time.Sleep(400 * time.Millisecond)
	close(stop)
	wg.Wait()
}

// A managed host tells a server where to listen through PORT, and a
// server that only reads its own variable binds a port nothing routes
// to — a deploy that builds, starts, reports healthy and refuses every
// connection.
func TestListenAddr(t *testing.T) {
	for _, tc := range []struct {
		name       string
		signalAddr string
		port       string
		want       string
	}{
		{"nothing set", "", "", ":8080"},
		{"PORT alone, as a managed host sets it", "", "10000", ":10000"},
		{"PORT already carrying its colon", "", ":10000", ":10000"},
		{"SIGNAL_ADDR wins, because it is ours", "127.0.0.1:9999", "10000", "127.0.0.1:9999"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SIGNAL_ADDR", tc.signalAddr)
			t.Setenv("PORT", tc.port)
			if got := listenAddr(); got != tc.want {
				t.Fatalf("listenAddr() = %q, want %q", got, tc.want)
			}
		})
	}
}

// A Client waiting for a Depot that is not here yet should be told the
// moment it arrives, rather than having to ask again.
//
// Asking again was the only mechanism, and no interval is a good one:
// four seconds is a long time to stare at a phone you have just switched
// on, and shorter intervals are waste. The suggestion this replaced was
// to reload the whole page once a second.
func TestWatchIsToldWhenTheDepotRegisters(t *testing.T) {
	inProcess(t)
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	client := dial(t, url)
	_, priv, _ := ed25519.GenerateKey(nil)
	depotID := idOf(priv)
	send(t, client, Envelope{Type: TypeWatch, DepotID: depotID})

	// Waiting, not answered: read with a deadline to prove the silence
	// and the connection is broken for good afterwards, which is worse
	// than useless here. The registry is the fact under test anyway.
	waitFor(t, func() bool {
		hub.waiting.mu.Lock()
		defer hub.waiting.mu.Unlock()
		return len(hub.waiting.by[depotID]) == 1
	}, "the watcher to be recorded")

	depot := dial(t, url)
	registerAs(t, depot, depotID, priv)

	got := recvEnvelope(t, client)
	if got.Type != TypeDepotOnline || got.DepotID != depotID {
		t.Fatalf("expected %s for %q, got %s for %q", TypeDepotOnline, depotID, got.Type, got.DepotID)
	}
}

// A Depot that is already registered is not something to wait for.
func TestWatchAnswersAtOnceWhenAlreadyOnline(t *testing.T) {
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depot := dial(t, url)
	depotID := registerDepot(t, depot)

	client := dial(t, url)
	send(t, client, Envelope{Type: TypeWatch, DepotID: depotID})

	got := recvEnvelope(t, client)
	if got.Type != TypeDepotOnline {
		t.Fatalf("expected %s, got %s", TypeDepotOnline, got.Type)
	}
}

// A watcher that goes away is forgotten, or the notice is written to a
// socket that is not there and the map grows for ever.
func TestWatchersAreForgottenWhenTheySwitchOff(t *testing.T) {
	inProcess(t)
	hub := newHubForTest()
	srv, url := testServer(t, hub)
	defer srv.Close()

	depotID := "depot-watched-then-abandoned"
	client := dial(t, url)
	send(t, client, Envelope{Type: TypeWatch, DepotID: depotID})
	waitFor(t, func() bool {
		hub.waiting.mu.Lock()
		defer hub.waiting.mu.Unlock()
		return len(hub.waiting.by[depotID]) == 1
	}, "the watcher to be recorded")
	client.Close()

	waitFor(t, func() bool {
		hub.waiting.mu.Lock()
		defer hub.waiting.mu.Unlock()
		return len(hub.waiting.by[depotID]) == 0
	}, "the watcher to be forgotten")
}

// waitFor polls a condition rather than sleeping a guessed interval.
func waitFor(t *testing.T, done func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
