package routes

import (
	"net/http"
	"testing"

	"vaultchat/backend-go/internal/emitx"
)

// Decline from the notification reaches the caller, stamped with who declined.
func TestCallDecline(t *testing.T) {
	var uids []string
	var event string
	var sent map[string]any
	old := emitx.LocalToUids
	emitx.LocalToUids = func(u []string, e string, p any) { uids, event, sent = u, e, p.(map[string]any) }
	t.Cleanup(func() { emitx.LocalToUids = old })

	mux := http.NewServeMux()
	RegisterCalls(mux)
	do := func(body string) int {
		code, _ := call(t, mux, "callee", "POST", "/call/decline", body)
		return code
	}
	if c := do(`{"callerId":"caller","callId":"chat1","from":"someone else"}`); c != 200 {
		t.Fatalf("got %d", c)
	}
	if len(uids) != 1 || uids[0] != "caller" || event != "webrtc_end" || sent["from"] != "callee" || sent["chatId"] != "chat1" {
		t.Errorf("sent %v %q %v", uids, event, sent)
	}
	uids = nil
	if c := do(`{"callId":"chat1"}`); c != 400 || uids != nil {
		t.Errorf("no caller: got %d, sent to %v", c, uids)
	}
}
