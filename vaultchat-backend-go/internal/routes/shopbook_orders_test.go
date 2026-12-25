package routes

// Money on a Shop Book order: whose price counts, what a coupon is worth once
// items drop out, and what may still change after the order is closed.
//
// Same scratch-database setup as TestShopRejectReason:
//
//	SHOP_TEST_DB=1 JWT_SECRET=test DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… \
//	go test ./internal/routes -run TestShop

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"vaultchat/backend-go/internal/db"
)

func TestShopOrders(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	mux := http.NewServeMux()
	RegisterShopBook(mux)

	row := func(q string, args []any, dest ...any) {
		t.Helper()
		if err := db.Pool.QueryRow(ctx, q, args...).Scan(dest...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	newUser := func(email string) (id string) {
		t.Helper()
		row(`INSERT INTO users (email, name) VALUES ($1, 'Test') RETURNING id`, []any{email}, &id)
		t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, id) })
		return id
	}
	want := func(what string, got, exp any) {
		t.Helper()
		if fmt.Sprint(got) != fmt.Sprint(exp) {
			t.Errorf("%s: got %v, want %v", what, got, exp)
		}
	}

	owner, cust := newUser("owner@orders.test"), newUser("customer@orders.test")
	var shop string
	row(`INSERT INTO shopbook_shop (owner_user_id, name, delivery, delivery_fee) VALUES ($1,'S',TRUE,30) RETURNING id`,
		[]any{owner}, &shop)
	exec(`INSERT INTO shopbook_product (shop_id, name, unit, price) VALUES ($1,'Rice','1kg',100), ($1,'Oil','1L',200), ($1,'Oil','1L',210)`, shop)
	exec(`INSERT INTO shopbook_coupon (shop_id, code, kind, value) VALUES ($1,'HALF','percent',50), ($1,'FLAT50','flat',50)`, shop)

	place := func(extra, items string) (int, string, float64) {
		t.Helper()
		code, out := call(t, mux, cust, "POST", "/shopbook/orders", `{"shopId":"`+shop+`"`+extra+`,"items":[`+items+`]}`)
		id, _ := out["id"].(string)
		total, _ := out["total"].(float64)
		return code, id, total
	}
	order := func(id string) (total, discount float64) {
		t.Helper()
		row(`SELECT total, discount FROM shopbook_order WHERE id=$1`, []any{id}, &total, &discount)
		return
	}
	item := func(id, name string) (itemID string) {
		t.Helper()
		row(`SELECT id FROM shopbook_order_item WHERE order_id=$1 AND name=$2`, []any{id, name}, &itemID)
		return
	}
	setAvail := func(id, name, body string) int {
		t.Helper()
		code, _ := call(t, mux, owner, "POST", "/shopbook/my-shop/orders/"+id+"/item/"+item(id, name), body)
		return code
	}

	// ── prices ──
	_, _, total := place("", `{"name":" rice","unit":"1KG","qty":2,"price":1}`)
	want("listed product uses the shop's price", total, 200)
	_, _, total = place("", `{"name":"Oil","unit":"1L","qty":1,"price":200}`)
	want("a price matching either of two same-named products is kept", total, 200)
	_, _, total = place("", `{"name":"Fresh coriander","qty":1,"price":0}`)
	want("a typed item stays unpriced", total, 0)
	code, _, _ := place("", `{"name":"Rice","unit":"1kg","qty":1,"price":100},{"name":"Refund","qty":1,"price":-90}`)
	want("negative price refused", code, 400)

	// ── the same order sent twice ──
	line := `{"name":"Rice","unit":"1kg","qty":3,"price":100}`
	_, a, _ := place(`,"note":"twice"`, line)
	_, b, _ := place(`,"note":"twice"`, line)
	want("a resend is the same order", b, a)
	_, c, _ := place(`,"note":"twice"`, `{"name":"Rice","unit":"1kg","qty":1,"price":100},{"name":"Rice","unit":"1kg","qty":2,"price":100}`)
	if c == a || c == "" {
		t.Errorf("different lines with the same total must be a new order")
	}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); place(`,"note":"at once"`, line) }()
	}
	wg.Wait()
	var n int
	row(`SELECT COUNT(*) FROM shopbook_order WHERE shop_id=$1 AND note='at once'`, []any{shop}, &n)
	want("six simultaneous sends", n, 1)
	exec(`UPDATE shopbook_order SET created_at = NOW() - INTERVAL '5 minutes' WHERE id=$1`, a)
	_, b, _ = place(`,"note":"twice"`, line)
	if b == a {
		t.Errorf("the same basket later on must be a new order")
	}

	// ── coupon after items drop out ──
	two := `{"name":"Rice","unit":"1kg","qty":1,"price":100},{"name":"Oil","unit":"1L","qty":4,"price":200}`
	_, id, total := place(`,"couponCode":"half","delivery":true`, two)
	want("percent coupon + delivery", total, 480) // 900 - 450 + 30
	setAvail(id, "Oil", `{"availability":"unavailable"}`)
	total, disc := order(id)
	want("percent coupon on what is left", fmt.Sprint(total, disc), "80 50")
	setAvail(id, "Oil", `{"availability":"available"}`)
	total, disc = order(id)
	want("and back again", fmt.Sprint(total, disc), "480 450")

	_, id, _ = place(`,"couponCode":"FLAT50"`, two)
	setAvail(id, "Oil", `{"availability":"unavailable"}`)
	total, disc = order(id)
	want("flat coupon unchanged", fmt.Sprint(total, disc), "50 50")
	exec(`DELETE FROM shopbook_coupon WHERE shop_id=$1 AND code='FLAT50'`, shop)
	setAvail(id, "Rice", `{"availability":"available"}`)
	total, disc = order(id)
	want("deleted coupon keeps the agreed amount", fmt.Sprint(total, disc), "50 50")

	// ── nothing changes once the order is closed ──
	setAvail(id, "Oil", `{"availability":"alternative","altName":"Ghee","altPrice":10}`)
	exec(`UPDATE shopbook_order SET status='completed' WHERE id=$1`, id)
	want("owner edit after completion", setAvail(id, "Oil", `{"availability":"available"}`), 409)
	code, _ = call(t, mux, cust, "POST", "/shopbook/orders/"+id+"/item/"+item(id, "Oil")+"/decision", `{"accept":true}`)
	want("customer decision after completion", code, 409)
	total, _ = order(id)
	want("closed total", total, 850) // 100 + 800 - 50, as when it was completed

	// ── coupon bounds, shop settings ──
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop/coupons", `{"code":"BIG","kind":"percent","value":150}`)
	want("150% coupon refused", code, 400)
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed"}`)
	want("save without delivery fields", code, 200)
	var delivery bool
	var fee float64
	row(`SELECT delivery, delivery_fee FROM shopbook_shop WHERE id=$1`, []any{shop}, &delivery, &fee)
	want("delivery settings survive", fmt.Sprint(delivery, fee), "true 30")
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed","delivery":false,"deliveryFee":0}`)
	row(`SELECT delivery, delivery_fee FROM shopbook_shop WHERE id=$1`, []any{shop}, &delivery, &fee)
	want("and can still be switched off", fmt.Sprint(code, delivery, fee), "200 false 0")
	fresh := newUser("new-owner@orders.test")
	code, _ = call(t, mux, fresh, "POST", "/shopbook/my-shop", `{"name":"Brand new"}`)
	want("a new shop without delivery fields", code, 200)

	// ── a whole order, to the khata, the invoice and the inbox ──
	// All of these store JSON, which the default exec mode refused as bytes:
	// a shop could not be saved and an order could not be completed.
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed","taxConfig":{"gstin":"29ABCDE1234F1Z5"}}`)
	var gstin string
	row(`SELECT COALESCE(tax_config->>'gstin','') FROM shopbook_shop WHERE id=$1`, []any{shop}, &gstin)
	want("tax details saved", fmt.Sprintf("%d %s", code, gstin), "200 29ABCDE1234F1Z5")
	_, id, _ = place(`,"note":"full run"`, `{"name":"Rice","unit":"1kg","qty":3,"price":100}`)
	want("review", setAvail(id, "Rice", `{"availability":"available"}`), 200)
	for _, st := range []string{"accepted", "preparing", "packing", "ready", "collected"} {
		code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop/orders/"+id+"/status", `{"status":"`+st+`"}`)
		want("order "+st, code, 200)
	}
	var khata float64
	row(`SELECT COALESCE(SUM(amount),0) FROM shopbook_ledger WHERE order_id=$1`, []any{id}, &khata)
	want("khata entry", khata, 300)
	code, inv := call(t, mux, cust, "GET", "/shopbook/orders/"+id+"/invoice", "")
	lineItems, _ := inv["items"].([]any)
	want("invoice", fmt.Sprint(code, len(lineItems), inv["total"]), "200 1 300")
	row(`SELECT COUNT(*) FROM shopbook_notification WHERE user_id=$1 AND data->>'orderId'=$2`, []any{cust, id}, &n)
	want("customer's inbox has every step", n, 5)

	req := httptest.NewRequest("POST", "/", strings.NewReader(`{"code":"zz","name":"Testland","currencySymbol":"T","taxSplit":["A","B"]}`))
	rec := httptest.NewRecorder()
	sbAdminSaveCountry(rec, req)
	want("admin saves a country", rec.Code, 200)
	row(`SELECT COUNT(*) FROM shopbook_admin_log WHERE target='ZZ' AND detail->>'name'='Testland'`, nil, &n)
	want("and it is logged", n, 1)
	exec(`DELETE FROM shopbook_country WHERE code='ZZ'`)

	// ── dashboard ──
	exec(`DELETE FROM shopbook_order WHERE shop_id=$1`, shop)
	exec(`INSERT INTO shopbook_order (shop_id, customer_user_id, status, total) VALUES
	      ($1,$2,'pending',10), ($1,$2,'accepted',20), ($1,$2,'completed',40), ($1,$2,'rejected',800), ($1,$2,'cancelled',900)`, shop, cust)
	_, dash := call(t, mux, owner, "GET", "/shopbook/my-shop/dashboard", "")
	want("orders waiting", dash["pendingOrders"], 2)
	want("sales leave out rejected and cancelled", dash["todaySales"], 70)
}
