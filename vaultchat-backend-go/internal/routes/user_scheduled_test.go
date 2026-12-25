package routes

import (
	"context"
	"net/http"
	"os"
	"testing"
	"time"

	"vaultchat/backend-go/internal/db"
)

// Scheduling a message that carries meta (a GIF, for example) answered 500:
// see the metaParam note in the handler. Same setup as TestShopOrders.
func TestScheduleMessageWithMeta(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	var user, chat string
	if err := db.Pool.QueryRow(ctx, `INSERT INTO users (email, name) VALUES ('sched@routes.test','S') RETURNING id`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	if err := db.Pool.QueryRow(ctx, `INSERT INTO chats (type) VALUES ('group') RETURNING id`).Scan(&chat); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = db.Pool.Exec(ctx, `DELETE FROM chats WHERE id=$1`, chat)
		_, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, user)
	})
	if _, err := db.Pool.Exec(ctx, `INSERT INTO chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`, chat, user); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	RegisterUser(mux)
	at := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for name, meta := range map[string]string{"object": `{"k":"v"}`, "none": `null`} {
		code, out := call(t, mux, user, "POST", "/user/scheduled-messages",
			`{"chatId":"`+chat+`","sendAt":"`+at+`","type":"text","content":"hi","meta":`+meta+`}`)
		if code != 200 {
			t.Errorf("%s: got %d %v", name, code, out)
		}
		if m, _ := out["meta"].(map[string]any); name == "object" && m["k"] != "v" {
			t.Errorf("meta came back as %v", out["meta"])
		}
	}
}
