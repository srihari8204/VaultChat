package routes

// What a customer is told when a shop rejects an order. The owner can pick a
// fixed reason or "other" and type their own; the typed text used to be
// dropped, so the customer only ever saw "Other".
//
// Runs against a scratch database with the migrations applied:
//
//	SHOP_TEST_DB=1 JWT_SECRET=test DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… \
//	go test ./internal/routes -run TestShopRejectReason

import (
	"context"
	"os"
	"strings"
	"testing"

	"net/http"

	"vaultchat/backend-go/internal/db"
)

func TestShopRejectReason(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	mux := http.NewServeMux()
	RegisterShopBook(mux)

	newUser := func(email string) string {
		t.Helper()
		var id string
		if err := db.Pool.QueryRow(ctx,
			`INSERT INTO users (email, name) VALUES ($1, 'Test') RETURNING id`, email).Scan(&id); err != nil {
			t.Fatalf("user: %v", err)
		}
		t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, id) })
		return id
	}
	owner, customer := newUser("shop-owner@reject.test"), newUser("shop-customer@reject.test")

	var shop string
	if err := db.Pool.QueryRow(ctx,
		`INSERT INTO shopbook_shop (owner_user_id, name) VALUES ($1, 'Test shop') RETURNING id`, owner).Scan(&shop); err != nil {
		t.Fatalf("shop: %v", err)
	}
	reject := func(body string) (int, string, string) {
		t.Helper()
		var order string
		if err := db.Pool.QueryRow(ctx,
			`INSERT INTO shopbook_order (shop_id, customer_user_id, status) VALUES ($1, $2, 'pending') RETURNING id`,
			shop, customer).Scan(&order); err != nil {
			t.Fatalf("order: %v", err)
		}
		code, _ := call(t, mux, owner, "POST", "/shopbook/my-shop/orders/"+order+"/status", body)
		var reason, note string
		if err := db.Pool.QueryRow(ctx,
			`SELECT o.reject_reason, COALESCE((SELECT e.note FROM shopbook_order_event e
			   WHERE e.order_id = o.id AND e.status = 'rejected' ORDER BY e.id DESC LIMIT 1), '')
			   FROM shopbook_order o WHERE o.id = $1`, order).Scan(&reason, &note); err != nil {
			t.Fatalf("read back: %v", err)
		}
		return code, reason, note
	}

	long := strings.Repeat("ఆ", 250) // multi-byte: the cap must count characters
	for _, c := range []struct {
		name, body, reason, note string
		code                     int
	}{
		{"fixed reason", `{"status":"rejected","reason":"out_of_stock"}`, "out_of_stock", "Out of Stock", 200},
		{"typed reason", `{"status":"rejected","reason":"other","note":"  Delivery van broke down  "}`,
			"Delivery van broke down", "Delivery van broke down", 200},
		{"other, nothing typed", `{"status":"rejected","reason":"other","note":"  "}`, "other", sbRejectReasons["other"], 200},
		{"note ignored for a fixed reason", `{"status":"rejected","reason":"quantity","note":"x"}`,
			"quantity", "Quantity Not Available", 200},
		{"over-long text is cut", `{"status":"rejected","reason":"other","note":"` + long + `"}`,
			strings.Repeat("ఆ", 200), strings.Repeat("ఆ", 200), 200},
		{"unknown code refused", `{"status":"rejected","reason":"because","note":"x"}`, "", "", 400},
	} {
		code, reason, note := reject(c.body)
		if code != c.code || reason != c.reason || note != c.note {
			t.Errorf("%s: got %d %q / %q, want %d %q / %q", c.name, code, reason, note, c.code, c.reason, c.note)
		}
	}
}
