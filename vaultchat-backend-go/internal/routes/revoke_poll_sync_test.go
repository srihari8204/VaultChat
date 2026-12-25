package routes

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/emitx"
)

// Two things other members of a chat were never told: that a photo was taken
// back while their phone was offline, and that a poll vote had MOVED rather than
// been added. Same setup as TestShopOrders.
func TestRevokeAndPollVoteReachTheOtherMembers(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	mux := http.NewServeMux()
	RegisterChats(mux)
	RegisterUploads(mux)

	one := func(dst any, q string, args ...any) {
		t.Helper()
		if err := db.Pool.QueryRow(ctx, q, args...).Scan(dst); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	var sender, reader, chat, att, photo, poll string
	one(&sender, `INSERT INTO users (email) VALUES ('sender@revoke.test') RETURNING id`)
	one(&reader, `INSERT INTO users (email) VALUES ('reader@revoke.test') RETURNING id`)
	one(&chat, `INSERT INTO chats (type) VALUES ('group') RETURNING id`)
	t.Cleanup(func() {
		_, _ = db.Pool.Exec(ctx, `DELETE FROM chats WHERE id=$1`, chat)
		_, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id = ANY($1::uuid[])`, []string{sender, reader})
	})
	for _, u := range []string{sender, reader} {
		if _, err := db.Pool.Exec(ctx, `INSERT INTO chat_members (chat_id, user_id, role) VALUES ($1,$2,'member')`, chat, u); err != nil {
			t.Fatal(err)
		}
	}
	one(&att, `INSERT INTO attachments (owner_user_id, filename, mime_type, size_bytes, storage_path, purpose)
	           VALUES ($1,'p.jpg','image/jpeg',10,'revoke-test/p.jpg','chat') RETURNING id`, sender)
	one(&photo, `INSERT INTO messages (chat_id, sender_id, type, content, meta)
	             VALUES ($1,$2,'image','words',jsonb_build_object('attachmentId',$3::text)) RETURNING id::text`, chat, sender, att)
	one(&poll, `INSERT INTO messages (chat_id, sender_id, type, content, meta)
	            VALUES ($1,$2,'poll','q','{"optionCount":3}') RETURNING id::text`, chat, sender)

	// ── the photo ──
	before := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	mutations := func() []any {
		t.Helper()
		code, out := call(t, mux, reader, "GET", "/chats/delta?since="+poll+"&mutationCursor="+url.QueryEscape(before+"|0"), "")
		if code != 200 {
			t.Fatalf("delta: %d %v", code, out)
		}
		list, _ := out["mutations"].([]any)
		return list
	}
	if n := len(mutations()); n != 0 {
		t.Fatalf("before the revoke: %d mutations, want 0", n)
	}
	if code, out := call(t, mux, reader, "POST", "/uploads/"+att+"/revoke", ""); code != 403 {
		t.Errorf("someone else's photo: got %d %v, want 403", code, out)
	}
	if code, out := call(t, mux, sender, "POST", "/uploads/"+att+"/revoke", ""); code != 200 {
		t.Fatalf("revoke: %d %v", code, out)
	}
	list := mutations()
	if len(list) != 1 {
		t.Fatalf("a phone coming back online got %d mutations, want the revoked photo", len(list))
	}
	row := list[0].(map[string]any)
	meta, _ := row["meta"].(map[string]any)
	if fmt.Sprint(row["id"]) != photo || meta["revoked"] != true || meta["attachmentId"] != att {
		t.Errorf("mutation = %v, want message %s marked revoked", row, photo)
	}

	// ── the poll ──
	var mu sync.Mutex
	var heard []string
	restore := emitx.LocalFanOutChat
	emitx.LocalFanOutChat = func(_ context.Context, _, event string, payload any, _ string) {
		mu.Lock()
		defer mu.Unlock()
		heard = append(heard, fmt.Sprintf("%s %v", event, payload.(map[string]any)["optionIndex"]))
	}
	defer func() { emitx.LocalFanOutChat = restore }()
	vote := func(option int, want ...string) {
		t.Helper()
		mu.Lock()
		heard = nil
		mu.Unlock()
		if code, out := call(t, mux, reader, "POST", "/chats/"+chat+"/messages/"+poll+"/vote", fmt.Sprintf(`{"optionIndex":%d}`, option)); code != 200 {
			t.Fatalf("vote: %d %v", code, out)
		}
		got := map[string]bool{}
		for i := 0; i < 50 && len(got) < len(want); i++ {
			time.Sleep(20 * time.Millisecond)
			mu.Lock()
			for _, h := range heard {
				got[h] = true
			}
			mu.Unlock()
		}
		if len(got) != len(want) {
			t.Errorf("vote for %d: members heard %v, want %v", option, got, want)
		}
		for _, w := range want {
			if !got[w] {
				t.Errorf("vote for %d: members heard %v, want %q among them", option, got, w)
			}
		}
	}
	vote(0, "poll_voted 0")
	vote(2, "poll_unvoted 0", "poll_voted 2")
	var votes int
	one(&votes, `SELECT COUNT(*) FROM poll_votes WHERE message_id=$1`, poll)
	if votes != 1 {
		t.Errorf("%d votes stored for one person in a single-answer poll, want 1", votes)
	}
}
