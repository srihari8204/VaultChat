package jobs

// Scheduled messages against a scratch database with the migrations applied:
//
//	JOBS_TEST_DB=1 DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… go test ./internal/jobs
//
// One row Postgres refuses used to block everyone's scheduled messages for
// good, while the others in its batch were announced again on every pass.

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/emitx"
)

func TestSweepScheduledMessages(t *testing.T) {
	if os.Getenv("JOBS_TEST_DB") != "1" {
		t.Skip("set JOBS_TEST_DB=1 and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	row := func(q string, args []any, dest ...any) {
		t.Helper()
		if err := db.Pool.QueryRow(ctx, q, args...).Scan(dest...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}

	var user, chat string
	row(`INSERT INTO users (email, name) VALUES ('sched@jobs.test','S') RETURNING id`, nil, &user)
	row(`INSERT INTO chats (type) VALUES ('group') RETURNING id`, nil, &chat)
	t.Cleanup(func() {
		_, _ = db.Pool.Exec(ctx, `DELETE FROM chats WHERE id=$1`, chat)
		_, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, user)
	})
	if _, err := db.Pool.Exec(ctx, `INSERT INTO chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`, chat, user); err != nil {
		t.Fatal(err)
	}
	schedule := func(content string, meta any) {
		t.Helper()
		if _, err := db.Pool.Exec(ctx,
			`INSERT INTO scheduled_messages (user_id, chat_id, type, content, meta, send_at)
			 VALUES ($1,$2,'text',$3,$4, NOW() - INTERVAL '1 minute')`, user, chat, content, meta); err != nil {
			t.Fatal(err)
		}
	}

	// Every announcement must be about a message that is already readable.
	var mu sync.Mutex
	announced, early := map[string]int{}, 0
	emitx.LocalFanOutChat = func(_ context.Context, _, _ string, payload any, _ string) {
		p, _ := payload.(map[string]any)
		id, _ := p["id"].(string)
		var n int
		_ = db.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM messages WHERE id=$1::text::bigint`, id).Scan(&n)
		mu.Lock()
		defer mu.Unlock()
		if c, _ := p["content"].(*string); c != nil {
			announced[*c]++
		}
		if n == 0 {
			early++
		}
	}
	t.Cleanup(func() { emitx.LocalFanOutChat = nil })

	// Stands in for any row the messages table refuses.
	for _, q := range []string{
		`CREATE OR REPLACE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS
		 $$ BEGIN IF NEW.content = 'refused' THEN RAISE EXCEPTION 'refused by test'; END IF; RETURN NEW; END $$`,
		`CREATE TRIGGER test_refuse BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION test_refuse()`,
	} {
		if _, err := db.Pool.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DROP FUNCTION test_refuse() CASCADE`) })

	schedule("before", nil)
	// 'thumb' is private meta: announced to phones, never kept on the row.
	schedule("with meta", `{"attachmentId":"a1","thumb":"x"}`)
	schedule("refused", nil)
	schedule("after", nil)
	sweepScheduledMessages(ctx)
	sweepScheduledMessages(ctx)
	time.Sleep(300 * time.Millisecond) // announcements are sent on their own goroutines

	mu.Lock()
	defer mu.Unlock()
	for _, c := range []string{"before", "with meta", "after"} {
		var stored int
		row(`SELECT COUNT(*) FROM messages WHERE chat_id=$1 AND content=$2`, []any{chat, c}, &stored)
		if stored != 1 || announced[c] != 1 {
			t.Errorf("%q: stored %d times, announced %d times, want 1 and 1", c, stored, announced[c])
		}
	}
	if announced["refused"] != 0 {
		t.Errorf("a message that was not stored was announced")
	}
	if early != 0 {
		t.Errorf("%d announcement(s) came before the message could be read", early)
	}
	var meta string
	row(`SELECT meta::text FROM messages WHERE chat_id=$1 AND content='with meta'`, []any{chat}, &meta)
	if meta != `{"attachmentId": "a1"}` {
		t.Errorf("stored meta: %q", meta)
	}
}
