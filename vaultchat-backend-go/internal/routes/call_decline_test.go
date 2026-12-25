package routes

import (
	"fmt"
	"net/http"
	"testing"

	"vaultchat/backend-go/internal/emitx"
	"vaultchat/backend-go/internal/vault"
)

// Decline from the ring notification, with the app closed: the ticket that came
// with the ring is the only proof, and it is good for that one ring.
func TestCallDecline(t *testing.T) {
	t.Setenv("VAULTCHAT_LOOKUP_PEPPER", "test-pepper-value")
	var uids []string
	var event string
	var sent map[string]any
	old := emitx.LocalToUids
	emitx.LocalToUids = func(u []string, e string, p any) { uids, event, sent = u, e, p.(map[string]any) }
	t.Cleanup(func() { emitx.LocalToUids = old })

	mux := http.NewServeMux()
	RegisterCalls(mux)
	sign := func(callID, callerID, calleeID string, ttl int64) string {
		tk, err := vault.SignTicket(callDeclineTicket(callID, callerID, calleeID), ttl)
		if err != nil {
			t.Fatalf("SignTicket: %v", err)
		}
		return tk
	}
	do := func(callID, callerID, calleeID, ticket string) int {
		uids = nil
		code, _ := call(t, mux, "", "POST", "/call/decline", fmt.Sprintf(
			`{"callId":%q,"callerId":%q,"calleeId":%q,"ticket":%q}`, callID, callerID, calleeID, ticket))
		return code
	}

	good := sign("chat1", "caller", "callee", 120)
	if c := do("chat1", "caller", "callee", good); c != 200 {
		t.Fatalf("the ring's own ticket: got %d", c)
	}
	if len(uids) != 1 || uids[0] != "caller" || event != "webrtc_end" || sent["from"] != "callee" || sent["chatId"] != "chat1" {
		t.Errorf("sent %v %q %v", uids, event, sent)
	}

	for name, a := range map[string][4]string{
		"another caller":              {"chat1", "someone", "callee", good},
		"another callee":              {"chat1", "caller", "someone", good},
		"another chat":                {"chat2", "caller", "callee", good},
		"a made-up ticket":            {"chat1", "caller", "callee", good + "x"},
		"an expired ticket":           {"chat1", "caller", "callee", sign("chat1", "caller", "callee", -1)},
		"some other ticket":           {"chat1", "caller", "callee", mustSign(t, "recover:callee")},
		"a caller hidden in the chat": {"chat1", "victim", "caller:callee", sign("victim:caller:callee:chat1", "caller", "callee", 120)},
	} {
		if c := do(a[0], a[1], a[2], a[3]); c != 403 || uids != nil {
			t.Errorf("%s: got %d, sent to %v", name, c, uids)
		}
	}
	if c := do("chat1", "", "callee", good); c != 400 || uids != nil {
		t.Errorf("no caller: got %d, sent to %v", c, uids)
	}
	if c := do("chat1", "caller", "callee", ""); c != 400 || uids != nil {
		t.Errorf("no ticket: got %d, sent to %v", c, uids)
	}
}

func mustSign(t *testing.T, data string) string {
	t.Helper()
	tk, err := vault.SignTicket(data, 120)
	if err != nil {
		t.Fatalf("SignTicket: %v", err)
	}
	return tk
}
