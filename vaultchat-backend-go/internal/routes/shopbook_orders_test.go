package routes

// Money and stock on a Shop Book order: a resend from an app that sends no
// idempotency key, a coupon once items drop out, an accepted alternative, what
// the invoice says was packed, and the totals a shopkeeper reads afterwards.
//
// Same scratch-database setup as TestShopRejectReason:
//
//	SHOP_TEST_DB=1 JWT_SECRET=test DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… \
//	go test ./internal/routes -run TestShopOrders

import (
	"context"
	"fmt"
	"net/http"
	"os"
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
	RegisterShopBookBilling(mux)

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

	// Two customers, because placing orders is rate limited per person.
	owner, cust, cust2 := newUser("owner@orders.test"), newUser("customer@orders.test"), newUser("customer2@orders.test")
	var shop, rice string
	row(`INSERT INTO shopbook_shop (owner_user_id, name, approved, delivery, delivery_fee)
	     VALUES ($1,'S',TRUE,TRUE,30) RETURNING id`, []any{owner}, &shop)
	row(`INSERT INTO shopbook_product (shop_id, name, unit, price, track_stock) VALUES ($1,'Rice','1kg',100,TRUE) RETURNING id`,
		[]any{shop}, &rice)
	exec(`INSERT INTO shopbook_product (shop_id, name, unit, price) VALUES ($1,'Oil','1L',200)`, shop)
	exec(`INSERT INTO shopbook_stock (product_id, shop_id, on_hand) VALUES ($1,$2,50)`, rice, shop)
	exec(`INSERT INTO shopbook_coupon (shop_id, code, kind, value) VALUES ($1,'HALF','percent',50)`, shop)

	placeAs := func(uid, extra, items string) (int, string, float64) {
		t.Helper()
		code, out := call(t, mux, uid, "POST", "/shopbook/orders", `{"shopId":"`+shop+`"`+extra+`,"items":[`+items+`]}`)
		id, _ := out["id"].(string)
		total, _ := out["total"].(float64)
		return code, id, total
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
	setStatus := func(id, st string) int {
		t.Helper()
		code, _ := call(t, mux, owner, "POST", "/shopbook/my-shop/orders/"+id+"/status", `{"status":"`+st+`"}`)
		return code
	}
	money := func(id string) string {
		t.Helper()
		var total, disc float64
		row(`SELECT total, discount FROM shopbook_order WHERE id=$1`, []any{id}, &total, &disc)
		return fmt.Sprint(total, disc)
	}

	// ── the same order sent twice by an app that sends no key ──
	line := `{"name":"Rice","unit":"1kg","qty":3,"price":100}`
	_, a, _ := placeAs(cust, `,"note":"twice"`, line)
	code, b, _ := placeAs(cust, `,"note":"twice"`, line)
	want("a resend is the same order", fmt.Sprint(code, b), fmt.Sprint(200, a))
	_, c, _ := placeAs(cust, `,"note":"twice"`, `{"name":"Rice","unit":"1kg","qty":1,"price":100},{"name":"Rice","unit":"1kg","qty":2,"price":100}`)
	if c == a || c == "" {
		t.Errorf("different lines with the same total must be a new order")
	}
	_, c, _ = placeAs(cust, `,"note":"twice","idempotencyKey":"orders-test-1"`, line)
	if c == a || c == "" {
		t.Errorf("an app that names its own attempts decides for itself what is new")
	}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); placeAs(cust, `,"note":"at once"`, line) }()
	}
	wg.Wait()
	var n int
	row(`SELECT COUNT(*) FROM shopbook_order WHERE shop_id=$1 AND note='at once'`, []any{shop}, &n)
	want("six simultaneous sends", n, 1)
	exec(`UPDATE shopbook_order SET created_at = NOW() - INTERVAL '5 minutes' WHERE id=$1`, a)
	_, b, _ = placeAs(cust, `,"note":"twice"`, line)
	if b == a || b == "" {
		t.Errorf("the same basket later on must be a new order")
	}

	// ── coupon after items drop out ──
	two := `{"name":"Rice","unit":"1kg","qty":1,"price":100},{"name":"Oil","unit":"1L","qty":4,"price":200}`
	_, id, total := placeAs(cust2, `,"couponCode":"half","delivery":true`, two)
	want("percent coupon + delivery", total, 480) // 900 - 450 + 30
	setAvail(id, "Oil", `{"availability":"unavailable"}`)
	want("percent coupon on what is left", money(id), "80 50")
	setAvail(id, "Oil", `{"availability":"available"}`)
	want("and back again", money(id), "480 450")

	// ── nothing changes once the order is closed ──
	setAvail(id, "Oil", `{"availability":"alternative","altName":"Ghee","altPrice":10}`)
	exec(`UPDATE shopbook_order SET status='completed' WHERE id=$1`, id)
	want("owner edit after completion", setAvail(id, "Oil", `{"availability":"available"}`), 409)
	code, _ = call(t, mux, cust2, "POST", "/shopbook/orders/"+id+"/item/"+item(id, "Oil")+"/decision", `{"accept":true}`)
	want("customer decision after completion", code, 409)

	// ── an accepted alternative is not the original product ──
	// More Rice than the shop holds; the customer takes something else instead.
	_, id, _ = placeAs(cust2, `,"note":"swap"`, `{"name":"Rice","unit":"1kg","qty":80,"price":100}`)
	want("suggest", setAvail(id, "Rice", `{"availability":"alternative","altName":"Wheat","altPrice":40}`), 200)
	code, _ = call(t, mux, cust2, "POST", "/shopbook/orders/"+id+"/item/"+item(id, "Rice")+"/decision", `{"accept":true}`)
	want("take the alternative", code, 200)
	want("shop accepts it", setStatus(id, "accepted"), 200)
	var held float64
	row(`SELECT reserved FROM shopbook_stock WHERE product_id=$1`, []any{rice}, &held)
	want("no Rice is held for a Wheat order", held, 0)

	// ── a whole order: the invoice says what was packed ──
	_, id, _ = placeAs(cust2, `,"note":"full run"`, `{"name":"Rice","unit":"1kg","qty":3,"price":100},{"name":"Oil","unit":"1L","qty":1,"price":200}`)
	setAvail(id, "Rice", `{"availability":"available"}`)
	setAvail(id, "Oil", `{"availability":"available"}`)
	for _, st := range []string{"accepted", "preparing", "packing"} {
		want("order "+st, setStatus(id, st), 200)
	}
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop/orders/"+id+"/bill",
		`{"lines":[{"id":"`+item(id, "Rice")+`","fulfilledQty":2.5},{"id":"`+item(id, "Oil")+`","removed":true}]}`)
	want("bill edited at the counter", code, 200)
	want("ready", setStatus(id, "ready"), 200)
	code, _ = call(t, mux, cust2, "POST", "/shopbook/orders/"+id+"/collected", "")
	want("collected", code, 200)
	var khata float64
	row(`SELECT COALESCE(SUM(amount),0) FROM shopbook_ledger WHERE order_id=$1`, []any{id}, &khata)
	want("khata entry", khata, 250)
	code, inv := call(t, mux, cust2, "GET", "/shopbook/orders/"+id+"/invoice", "")
	lines, _ := inv["items"].([]any)
	want("invoice lists only what was billed", fmt.Sprint(code, len(lines), inv["total"]), "200 1 250")
	if len(lines) == 1 {
		l, _ := lines[0].(map[string]any)
		want("invoice quantity is the packed one", fmt.Sprint(l["name"], l["qty"], l["total"]), "Rice2.5 250")
	}

	// ── reports ──
	exec(`INSERT INTO shopbook_entitlement (shop_id, plan, state) VALUES ($1,'pro','active')`, shop)
	exec(`DELETE FROM shopbook_order WHERE shop_id=$1 AND id<>$2`, shop, id)
	exec(`INSERT INTO shopbook_khata_customer (shop_id, name) VALUES ($1,'Ramesh'), ($1,'Sita')`, shop)
	exec(`INSERT INTO shopbook_ledger (shop_id, khata_customer_id, type, amount)
	      SELECT $1, id, CASE WHEN name='Sita' THEN 'payment' ELSE 'purchase' END, 400
	        FROM shopbook_khata_customer WHERE shop_id=$1`, shop)
	_, rep := call(t, mux, owner, "GET", "/shopbook/my-shop/reports", "")
	// Sita paid 400 in advance: that must not cancel what Ramesh owes.
	want("each walk-in is their own account", fmt.Sprint(rep["pendingTotal"], rep["pendingCustomers"]), "650 2")
	top, _ := rep["topProducts"].([]any)
	want("best sellers leave out removed lines", len(top), 1)
	if len(top) == 1 {
		p, _ := top[0].(map[string]any)
		want("and count what was packed", fmt.Sprint(p["name"], p["qty"], p["revenue"]), "Rice2.5 250")
	}

	// ── a khata longer than one page still has the right balance ──
	exec(`INSERT INTO shopbook_ledger (shop_id, customer_user_id, type, amount)
	      SELECT $1, $2, 'purchase', 10 FROM generate_series(1,250)`, shop, cust)
	_, led := call(t, mux, cust, "GET", "/shopbook/ledger/"+shop, "")
	entries, _ := led["entries"].([]any)
	want("balance over 250 entries", fmt.Sprint(len(entries), led["totalPurchase"], led["pending"]), "200 2500 2500")

	// ── coupon and product bounds, shop settings ──
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop/coupons", `{"code":"BIG","kind":"percent","value":150}`)
	want("150% coupon refused", code, 400)
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop/coupons", `{"code":"BIG","kind":"flat","value":150}`)
	want("150 off is fine", code, 200)
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop/products/bulk", `{"items":[{"name":"Good","price":5},{"name":"Bad","price":-5}]}`)
	row(`SELECT COUNT(*) FROM shopbook_product WHERE shop_id=$1 AND name IN ('Good','Bad')`, []any{shop}, &n)
	want("a negative price refuses the whole list", fmt.Sprint(code, n), "400 0")

	settings := func() string {
		t.Helper()
		var delivery bool
		var fee float64
		var gstin string
		row(`SELECT delivery, delivery_fee, COALESCE(tax_config->>'gstin','') FROM shopbook_shop WHERE id=$1`,
			[]any{shop}, &delivery, &fee, &gstin)
		return fmt.Sprint(delivery, " ", fee, " ", gstin)
	}
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed","taxConfig":{"gstin":"29ABCDE1234F1Z5"}}`)
	want("save without delivery fields", fmt.Sprint(code, " ", settings()), "200 true 30 29ABCDE1234F1Z5")
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed","delivery":false,"deliveryFee":0}`)
	want("delivery off, tax details not sent", fmt.Sprint(code, " ", settings()), "200 false 0 29ABCDE1234F1Z5")
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed","taxConfig":{}}`)
	want("tax details cleared on purpose", fmt.Sprint(code, " ", settings()), "200 false 0 ")
	code, _ = call(t, mux, owner, "POST", "/shopbook/my-shop", `{"name":"Renamed","deliveryFee":-1}`)
	want("negative delivery fee refused", code, 400)
	fresh := newUser("new-owner@orders.test")
	code, _ = call(t, mux, fresh, "POST", "/shopbook/my-shop", `{"name":"Brand new"}`)
	want("a new shop without delivery fields", code, 200)
}
