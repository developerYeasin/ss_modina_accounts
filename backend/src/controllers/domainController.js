const { query, transaction } = require('../config/db');
const { getEntity } = require('../models/registry');
const svc = require('../services/entityService');
const orders = require('../services/orderService');
const { badRequest, notFound } = require('../utils/errors');

const asyncH = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// ---------------- Orders ----------------

const nextNumber = asyncH(async (_req, res) => {
  res.json({ order_number: await orders.nextOrderNumber() });
});

const createOrder = asyncH(async (req, res) => {
  res.status(201).json(await orders.createOrder(req.body, req.user));
});

const updateOrder = asyncH(async (req, res) => {
  res.json(await orders.updateOrder(req.params.id, req.body, req.user));
});

/** Order + its payments + customer, for the detail and invoice screens. */
const orderDetail = asyncH(async (req, res) => {
  const [order] = await query('SELECT * FROM orders WHERE id = ? LIMIT 1', [req.params.id]);
  if (!order) throw notFound('অর্ডার পাওয়া যায়নি');
  const [payments, customer, setting, prior] = await Promise.all([
    query('SELECT * FROM payments WHERE order_id = ? AND archived = 0 ORDER BY date, created_date', [order.id]),
    order.customer_id
      ? query('SELECT * FROM customers WHERE id = ? LIMIT 1', [order.customer_id])
      : [],
    query('SELECT * FROM settings LIMIT 1'),
    // পূর্বের বাকি — what this customer owed before this memo: their opening due,
    // plus every other open order, less any payment not tied to an order.
    order.customer_id
      ? query(
        `SELECT
           (SELECT COALESCE(SUM(due),0) FROM orders
             WHERE customer_id = ? AND archived = 0 AND id <> ?)
         - (SELECT COALESCE(SUM(amount),0) FROM payments
             WHERE customer_id = ? AND archived = 0 AND order_id IS NULL)
           AS prior`,
        [order.customer_id, order.id, order.customer_id],
      )
      : [],
  ]);
  const previousDue = Number(prior[0]?.prior || 0)
    + Number(customer[0]?.opening_due || 0);
  res.json({
    order: svc.serialize(getEntity('Order'), order),
    payments,
    customer: customer[0] || null,
    previous_due: Math.round(previousDue * 100) / 100,
    setting: setting[0] || null,
    items: (() => { try { return JSON.parse(order.items_json || '[]'); } catch { return []; } })(),
  });
});

const updateOrderStatus = asyncH(async (req, res) => {
  const { status } = req.body || {};
  const allowed = ['New', 'In Progress', 'Ready', 'Delivered', 'Cancelled'];
  if (!allowed.includes(status)) throw badRequest(`status must be one of ${allowed.join(', ')}`);
  const order = await svc.update(getEntity('Order'), req.params.id, { status });
  await orders.audit(null, req.user, `Order status → ${status}`, 'Order', order.id, null, { status });
  res.json(order);
});

// ---------------- Payments ----------------

const createPayment = asyncH(async (req, res) => {
  res.status(201).json(await orders.createPayment(req.body, req.user));
});

const updatePayment = asyncH(async (req, res) => {
  res.json(await orders.updatePayment(req.params.id, req.body || {}, req.user));
});

const deletePayment = asyncH(async (req, res) => {
  res.json(await orders.deletePayment(req.params.id, req.user));
});

/**
 * জমা রসিদ — one installment, with the whole bill around it: the order total,
 * what was paid before this slip, this slip, and what is still left. A house
 * job paid in many parts gets a fresh slip each time.
 */
const paymentReceipt = asyncH(async (req, res) => {
  const [payment] = await query('SELECT * FROM payments WHERE id = ? LIMIT 1', [req.params.id]);
  if (!payment) throw notFound('পেমেন্ট পাওয়া যায়নি');

  const [order] = payment.order_id
    ? await query('SELECT * FROM orders WHERE id = ? LIMIT 1', [payment.order_id])
    : [null];
  const [customer] = payment.customer_id
    ? await query('SELECT * FROM customers WHERE id = ? LIMIT 1', [payment.customer_id])
    : [null];

  // Everything paid against the same bill (the order, or the customer's account
  // for a general deposit), in the order it was received.
  const history = order
    ? await query('SELECT * FROM payments WHERE order_id = ? AND archived = 0 ORDER BY date, created_date', [order.id])
    : customer
      ? await query('SELECT * FROM payments WHERE customer_id = ? AND archived = 0 ORDER BY date, created_date', [customer.id])
      : [payment];
  const idx = history.findIndex((p) => p.id === payment.id);
  const paidBefore = history.slice(0, idx).reduce((a, p) => a + Number(p.amount), 0);
  const paidUpto = paidBefore + Number(payment.amount);

  let billTotal;
  if (order) {
    billTotal = Number(order.total_selling);
  } else if (customer) {
    const [{ billed }] = await query(
      'SELECT COALESCE(SUM(total_selling),0) AS billed FROM orders WHERE customer_id = ? AND archived = 0',
      [customer.id],
    );
    billTotal = Number(billed) + Number(customer.opening_due || 0);
  } else {
    billTotal = Number(payment.amount);
  }

  res.json({
    payment,
    order: order ? svc.serialize(getEntity('Order'), order) : null,
    customer: customer || null,
    installment: idx + 1,
    history: history.slice(0, idx + 1),
    bill_total: billTotal,
    paid_before: paidBefore,
    paid_upto: paidUpto,
    remaining: Math.round((billTotal - paidUpto) * 100) / 100,
  });
});

// ---------------- Customers ----------------

const createCustomer = asyncH(async (req, res) => {
  const Customer = getEntity('Customer');
  const data = { ...req.body };
  if (!data.name) throw badRequest('কাস্টমারের নাম দিন');
  if (!data.customer_id) data.customer_id = await orders.nextCustomerCode();
  if (data.branch_id) {
    const [b] = await query('SELECT name FROM branches WHERE id = ? LIMIT 1', [data.branch_id]);
    data.branch_name = b ? b.name : '';
  }
  const customer = await svc.create(Customer, data, req.user.id);
  await orders.audit(null, req.user, 'Customer created', 'Customer', customer.id, null,
    { name: customer.name });
  res.status(201).json(customer);
});

const updateCustomer = asyncH(async (req, res) => {
  const Customer = getEntity('Customer');
  const data = { ...req.body };
  if (data.branch_id !== undefined) {
    const [b] = await query('SELECT name FROM branches WHERE id = ? LIMIT 1', [data.branch_id]);
    data.branch_name = b ? b.name : '';
  }
  res.json(await svc.update(Customer, req.params.id, data));
});

/** Customer + orders + payments + running due, for the customer detail screen. */
const customerDetail = asyncH(async (req, res) => {
  const [customer] = await query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
  if (!customer) throw notFound('কাস্টমার পাওয়া যায়নি');
  const [orderRows, paymentRows] = await Promise.all([
    query('SELECT * FROM orders WHERE customer_id = ? AND archived = 0 ORDER BY created_date DESC', [req.params.id]),
    query('SELECT * FROM payments WHERE customer_id = ? AND archived = 0 ORDER BY created_date DESC', [req.params.id]),
  ]);
  const billed = orderRows.reduce((a, o) => a + Number(o.total_selling), 0);
  const paid = paymentRows.reduce((a, p) => a + Number(p.amount), 0);
  res.json({
    customer,
    orders: orderRows,
    payments: paymentRows,
    summary: {
      orders: orderRows.length,
      billed,
      paid,
      due: billed + Number(customer.opening_due || 0) - paid,
    },
  });
});

// ---------------- Purchases ----------------

/** Correct a purchase; total and due are recomputed like on create. */
const updatePurchase = asyncH(async (req, res) => {
  const Purchase = getEntity('Purchase');
  const before = await svc.get(Purchase, req.params.id);
  const data = await purchaseTotals({ ...before, ...req.body });
  const saved = await svc.update(Purchase, req.params.id, data);
  await orders.audit(null, req.user, 'Purchase updated', 'Purchase', saved.id,
    { total_cost: before.total_cost, paid: before.paid }, { total_cost: saved.total_cost, paid: saved.paid });
  res.json(saved);
});

async function purchaseTotals(input) {
  const data = { ...input };

  // একাধিক আইটেম এলে (বিক্রয় মেমোর মতো) মোট সেগুলোর যোগফল থেকেই আসে।
  const items = (() => {
    const raw = data.items ?? data.items_json;
    if (Array.isArray(raw)) return raw;
    try { return JSON.parse(raw || '[]'); } catch { return []; }
  })().filter((it) => it && (it.name || Number(it.quantity) || Number(it.rate)));

  let total;
  if (items.length) {
    const clean = items.map((it) => {
      const quantity = Number(it.quantity) || 0;
      const rate = Number(it.rate) || 0;
      return {
        name: String(it.name || '').trim(),
        quantity,
        unit: String(it.unit || 'ft'),
        rate: Math.round(rate * 100) / 100,
        amount: Math.round(quantity * rate * 100) / 100,
      };
    });
    data.items_json = JSON.stringify(clean);
    total = clean.reduce((a, it) => a + it.amount, 0);
    // তালিকা ও লেজারে দেখানোর জন্য সারাংশ।
    data.material = clean[0].name + (clean.length > 1 ? ` + আরও ${clean.length - 1}` : '');
    data.quantity = clean.reduce((a, it) => a + it.quantity, 0);
    data.unit = clean[0].unit;
    data.unit_cost = 0;
  } else {
    data.items_json = null;
    total = Number(data.quantity || 0) * Number(data.unit_cost || 0);
  }

  data.total_cost = Math.round(total * 100) / 100;
  data.due = Math.round((total - Number(data.paid || 0)) * 100) / 100;
  if (data.supplier_id) {
    const [s] = await query('SELECT name FROM suppliers WHERE id = ? LIMIT 1', [data.supplier_id]);
    data.supplier_name = s ? s.name : '';
  }
  if (data.branch_id) {
    const [b] = await query('SELECT name FROM branches WHERE id = ? LIMIT 1', [data.branch_id]);
    data.branch_name = b ? b.name : '';
  }
  return data;
}

const createPurchase = asyncH(async (req, res) => {
  const data = await purchaseTotals(req.body || {});
  res.status(201).json(await svc.create(getEntity('Purchase'), data, req.user.id));
});

/**
 * Supplier ledger.
 *
 * The balance runs forward through time: the opening due carries in, every
 * purchase adds its full bill, and every payment — whether it was paid at the
 * time of purchase or handed over later — subtracts. So today's bill always
 * lands on top of whatever was owed before, and a later payment clears the
 * oldest debt first.
 */
const supplierDetail = asyncH(async (req, res) => {
  const [supplier] = await query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [req.params.id]);
  if (!supplier) throw notFound('সরবরাহকারী পাওয়া যায়নি');

  const [purchases, payments] = await Promise.all([
    query('SELECT * FROM purchases WHERE supplier_id = ? ORDER BY date, created_date', [req.params.id]),
    query('SELECT * FROM supplier_payments WHERE supplier_id = ? ORDER BY date, created_date', [req.params.id]),
  ]);

  const entries = [
    ...purchases.flatMap((p) => {
      const itemCount = (() => {
        try { return JSON.parse(p.items_json || '[]').length; } catch { return 0; }
      })();
      const rows = [{
        date: p.date,
        type: 'purchase',
        ref: p.material || '',
        description: itemCount > 1
          ? `${itemCount} আইটেম`
          : `${p.quantity} ${p.unit} × ${Number(p.unit_cost)}`,
        debit: Number(p.total_cost),
        credit: 0,
        source_id: p.id,
      }];
      // Cash handed over at the counter is a payment in its own right.
      if (Number(p.paid) > 0) {
        rows.push({
          date: p.date,
          type: 'purchase_paid',
          ref: p.material || '',
          description: 'ক্রয়ের সময় পরিশোধ',
          debit: 0,
          credit: Number(p.paid),
          source_id: p.id,
        });
      }
      return rows;
    }),
    ...payments.map((p) => ({
      date: p.date,
      type: 'payment',
      ref: p.reference || '',
      description: p.notes || p.method,
      debit: 0,
      credit: Number(p.amount),
      source_id: p.id,
    })),
  ].sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const openingDue = Number(supplier.opening_due || 0);
  let balance = openingDue;
  const ledger = entries.map((e) => {
    balance += e.debit - e.credit;
    return { ...e, balance };
  });

  const billed = purchases.reduce((a, p) => a + Number(p.total_cost), 0);
  const paidAtPurchase = purchases.reduce((a, p) => a + Number(p.paid), 0);
  const paidLater = payments.reduce((a, p) => a + Number(p.amount), 0);

  res.json({
    supplier,
    purchases: [...purchases].reverse(),
    payments: [...payments].reverse(),
    ledger,
    summary: {
      purchases: purchases.length,
      opening_due: openingDue,
      billed,
      paid: paidAtPurchase + paidLater,
      paid_at_purchase: paidAtPurchase,
      paid_later: paidLater,
      due: balance,
    },
  });
});

/** Record a payment against the supplier's running balance. */
const createSupplierPayment = asyncH(async (req, res) => {
  const SupplierPayment = getEntity('SupplierPayment');
  const supplierId = req.params.id;
  if (!Number(req.body?.amount)) throw badRequest('পরিমাণ দিন');

  const [supplier] = await query('SELECT name FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
  if (!supplier) throw notFound('সরবরাহকারী পাওয়া যায়নি');

  const payment = await svc.create(SupplierPayment, {
    ...req.body, supplier_id: supplierId, supplier_name: supplier.name,
  }, req.user.id);
  await orders.audit(null, req.user, 'Supplier payment added', 'SupplierPayment', payment.id,
    null, { supplier: supplier.name, amount: payment.amount });
  res.status(201).json(payment);
});

const deleteSupplierPayment = asyncH(async (req, res) => {
  const payment = await svc.get(getEntity('SupplierPayment'), req.params.paymentId);
  await svc.remove(getEntity('SupplierPayment'), req.params.paymentId);
  await orders.audit(null, req.user, 'Supplier payment deleted', 'SupplierPayment',
    payment.id, { amount: payment.amount }, null);
  res.json({ id: payment.id, deleted: true });
});

/** Every supplier with what they are still owed — the ক্রয় বাকি screen. */
const supplierDueList = asyncH(async (_req, res) => {
  const rows = await query(
    `SELECT s.id, s.name, s.mobile, s.business, s.opening_due,
            COALESCE(p.billed, 0)      AS billed,
            COALESCE(p.paid, 0)        AS paid_at_purchase,
            COALESCE(sp.paid, 0)       AS paid_later,
            COALESCE(p.purchases, 0)   AS purchases,
            p.last_purchase
       FROM suppliers s
       LEFT JOIN (
         SELECT supplier_id, COUNT(*) AS purchases, SUM(total_cost) AS billed,
                SUM(paid) AS paid, MAX(date) AS last_purchase
           FROM purchases GROUP BY supplier_id
       ) p ON p.supplier_id = s.id
       LEFT JOIN (
         SELECT supplier_id, SUM(amount) AS paid
           FROM supplier_payments GROUP BY supplier_id
       ) sp ON sp.supplier_id = s.id
      ORDER BY s.name`,
  );

  res.json(rows.map((r) => {
    const due = Number(r.opening_due) + Number(r.billed)
      - Number(r.paid_at_purchase) - Number(r.paid_later);
    return {
      id: r.id,
      name: r.name,
      mobile: r.mobile,
      business: r.business,
      purchases: Number(r.purchases),
      billed: Number(r.billed),
      paid: Number(r.paid_at_purchase) + Number(r.paid_later),
      opening_due: Number(r.opening_due),
      last_purchase: r.last_purchase,
      due,
    };
  }));
});

// ---------------- Loans ----------------

/** Loan + transactions; the balance is recomputed from the transaction rows. */
const loanDetail = asyncH(async (req, res) => {
  const [loan] = await query('SELECT * FROM loans WHERE id = ? LIMIT 1', [req.params.id]);
  if (!loan) throw notFound('হিসাব পাওয়া যায়নি');
  const txns = await query(
    'SELECT * FROM loan_txns WHERE loan_id = ? ORDER BY date, created_date', [req.params.id],
  );
  let balance = 0;
  const ledger = txns.map((t) => {
    balance += t.flow === 'increase' ? Number(t.amount) : -Number(t.amount);
    return { ...t, amount: Number(t.amount), balance };
  });
  res.json({ loan: { ...loan, balance }, ledger });
});

const createLoanTxn = asyncH(async (req, res) => {
  const LoanTxn = getEntity('LoanTxn');
  const loanId = req.params.id;
  const [loan] = await query('SELECT * FROM loans WHERE id = ? LIMIT 1', [loanId]);
  if (!loan) throw notFound('হিসাব পাওয়া যায়নি');

  const result = await transaction(async (conn) => {
    const txn = await svc.create(LoanTxn, {
      ...req.body, loan_id: loanId, person_name: loan.name,
    }, req.user.id, conn);
    const delta = txn.flow === 'increase' ? txn.amount : -txn.amount;
    await conn.execute('UPDATE loans SET balance = balance + ? WHERE id = ?', [delta, loanId]);
    return txn;
  });
  res.status(201).json(result);
});

/** loans.balance is a cache of the txn rows; rebuild it after any edit or delete. */
async function syncLoanBalance(conn, loanId) {
  await conn.execute(
    `UPDATE loans SET balance = (
       SELECT COALESCE(SUM(CASE WHEN flow = 'increase' THEN amount ELSE -amount END), 0)
         FROM loan_txns WHERE loan_id = ?) WHERE id = ?`,
    [loanId, loanId],
  );
}

const updateLoanTxn = asyncH(async (req, res) => {
  const LoanTxn = getEntity('LoanTxn');
  const before = await svc.get(LoanTxn, req.params.txnId);
  if (before.loan_id !== req.params.id) throw notFound('লেনদেন পাওয়া যায়নি');
  if (req.body.amount !== undefined && !Number(req.body.amount)) throw badRequest('পরিমাণ দিন');
  const txn = await transaction(async (conn) => {
    const row = await svc.update(LoanTxn, before.id, { ...req.body, loan_id: before.loan_id }, conn);
    await syncLoanBalance(conn, before.loan_id);
    return row;
  });
  res.json(txn);
});

const deleteLoanTxn = asyncH(async (req, res) => {
  const LoanTxn = getEntity('LoanTxn');
  const before = await svc.get(LoanTxn, req.params.txnId);
  if (before.loan_id !== req.params.id) throw notFound('লেনদেন পাওয়া যায়নি');
  await transaction(async (conn) => {
    await svc.remove(LoanTxn, before.id, conn);
    await syncLoanBalance(conn, before.loan_id);
  });
  res.json({ id: before.id, deleted: true });
});

// ---------------- খরচের খাত ----------------

/**
 * Add, rename or remove one expense head. A rename also moves every existing
 * expense to the new name, so old entries and reports follow the correction.
 *   { action: 'add', name } | { action: 'rename', from, to } | { action: 'remove', name }
 */
const manageExpenseCategory = asyncH(async (req, res) => {
  const { action } = req.body || {};
  const clean = (v) => String(v || '').trim();
  const [setting] = await query('SELECT id, expense_categories FROM settings LIMIT 1');
  if (!setting) throw notFound('সেটিংস পাওয়া যায়নি');
  let list = (() => { try { return JSON.parse(setting.expense_categories || '[]'); } catch { return []; } })();

  let renamed = 0;
  if (action === 'add') {
    const name = clean(req.body.name);
    if (!name) throw badRequest('খাতের নাম দিন');
    if (list.includes(name)) throw badRequest('এই খাত আগে থেকেই আছে');
    list.push(name);
  } else if (action === 'rename') {
    const from = clean(req.body.from);
    const to = clean(req.body.to);
    if (!from || !to) throw badRequest('পুরনো ও নতুন নাম দিন');
    if (from !== to && list.includes(to)) throw badRequest('এই নামে খাত আগে থেকেই আছে');
    list = list.includes(from) ? list.map((c) => (c === from ? to : c)) : [...list, to];
    const [r] = await query('UPDATE expenses SET category = ? WHERE category = ?', [to, from])
      .then((x) => [x]);
    renamed = r?.affectedRows || 0;
  } else if (action === 'remove') {
    const name = clean(req.body.name);
    list = list.filter((c) => c !== name);
  } else {
    throw badRequest('action দিন');
  }

  await query('UPDATE settings SET expense_categories = ? WHERE id = ?', [JSON.stringify(list), setting.id]);
  await orders.audit(null, req.user, `Expense category ${action}`, 'Setting', setting.id, null, req.body);
  res.json({ categories: list, renamed });
});

// ---------------- পাশের দোকান / পার্টি ----------------

/** How one entry moves the balance (positive = they owe us). */
function partyEffect(t) {
  const amount = Number(t.amount || 0);
  const cash = Number(t.cash_amount || 0);
  switch (t.type) {
    case 'give_goods': return amount - cash;   // মাল দিলাম, কিছু নগদ পেলাম
    case 'take_goods': return -(amount - cash); // মাল আনলাম, কিছু নগদ দিলাম
    case 'receive_cash': return -amount;       // তারা টাকা দিল
    case 'pay_cash': return amount;            // আমরা টাকা দিলাম
    default: return 0;
  }
}

/** Every party with its running balance — the পার্টি list. */
const partySummary = asyncH(async (_req, res) => {
  const [parties, txns] = await Promise.all([
    query('SELECT * FROM parties ORDER BY name'),
    query('SELECT party_id, type, amount, cash_amount, date FROM party_txns'),
  ]);
  res.json(parties.map((p) => {
    const own = txns.filter((t) => t.party_id === p.id);
    const sumType = (type) => own.filter((t) => t.type === type)
      .reduce((a, t) => a + Number(t.amount), 0);
    const balance = Number(p.opening_balance || 0) + own.reduce((a, t) => a + partyEffect(t), 0);
    return {
      ...p,
      entries: own.length,
      goods_given: sumType('give_goods'),
      goods_taken: sumType('take_goods'),
      balance: Math.round(balance * 100) / 100,
      last_date: own.map((t) => String(t.date)).sort().pop() || null,
    };
  }));
});

/** One party's খাতা: every entry with the running balance after it. */
const partyDetail = asyncH(async (req, res) => {
  const [party] = await query('SELECT * FROM parties WHERE id = ? LIMIT 1', [req.params.id]);
  if (!party) throw notFound('পার্টি পাওয়া যায়নি');
  const txns = await query(
    'SELECT * FROM party_txns WHERE party_id = ? ORDER BY date, created_date', [party.id],
  );
  let balance = Number(party.opening_balance || 0);
  const ledger = txns.map((t) => {
    const effect = partyEffect(t);
    balance += effect;
    return {
      ...t, amount: Number(t.amount), cash_amount: Number(t.cash_amount), effect, balance,
    };
  });
  const sumType = (type, key = 'amount') => ledger.filter((t) => t.type === type)
    .reduce((a, t) => a + t[key], 0);
  res.json({
    party,
    ledger,
    summary: {
      opening_balance: Number(party.opening_balance || 0),
      goods_given: sumType('give_goods'),
      goods_taken: sumType('take_goods'),
      cash_received: sumType('receive_cash') + sumType('give_goods', 'cash_amount'),
      cash_paid: sumType('pay_cash') + sumType('take_goods', 'cash_amount'),
      balance: Math.round(balance * 100) / 100,
    },
  });
});

// ---------------- Stock ----------------

const createStockItem = asyncH(async (req, res) => {
  const StockItem = getEntity('StockItem');
  const data = { ...req.body };
  if (data.current_stock === undefined) data.current_stock = Number(data.opening_stock || 0);
  res.status(201).json(await svc.create(StockItem, data, req.user.id));
});

/** Labels for the stock movement kinds. */
const STOCK_TYPES = { in: 'স্টক যোগ', sale: 'বিক্রি', use: 'নিজে ব্যবহার', adjust: 'সমন্বয়' };

/**
 * Move stock. Two ways it goes down, kept apart so neither is lost:
 *   sale — sold from stock: the money comes in as a payment (cash sheet + balance)
 *   use  — cut and used in the shop to make goods: stock only, no money
 * plus `in` (new stock) and `adjust` (a signed count correction).
 */
const adjustStock = asyncH(async (req, res) => {
  const { reason, notes, date } = req.body || {};
  const type = STOCK_TYPES[req.body?.type] ? req.body.type : 'adjust';
  let qty = Number(req.body?.quantity);
  if (!Number.isFinite(qty) || qty === 0) throw badRequest('পরিমাণ দিন');
  // Sale and use always take stock out, in always puts it in, whatever sign was typed.
  if (type === 'sale' || type === 'use') qty = -Math.abs(qty);
  if (type === 'in') qty = Math.abs(qty);

  const [item] = await query('SELECT * FROM stock_items WHERE id = ? LIMIT 1', [req.params.id]);
  if (!item) throw notFound('স্টক আইটেম পাওয়া যায়নি');

  const day = date || new Date().toISOString().slice(0, 10);
  const rate = type === 'sale' ? Number(req.body.rate || 0) : 0;
  const amount = type === 'sale'
    ? Math.round((req.body.amount !== undefined && req.body.amount !== ''
      ? Number(req.body.amount) : Math.abs(qty) * rate) * 100) / 100
    : 0;
  if (type === 'sale' && !(amount > 0)) throw badRequest('বিক্রির টাকার পরিমাণ দিন');

  const result = await transaction(async (conn) => {
    await conn.execute('UPDATE stock_items SET current_stock = current_stock + ? WHERE id = ?',
      [qty, item.id]);

    let paymentId = null;
    if (type === 'sale') {
      const [c] = req.body.customer_id
        ? await query('SELECT id, name FROM customers WHERE id = ? LIMIT 1', [req.body.customer_id])
        : [null];
      const payment = await svc.create(getEntity('Payment'), {
        customer_id: c?.id || null,
        customer_name: c?.name || 'স্টক বিক্রি',
        date: day,
        amount,
        method: req.body.method || 'Cash',
        received_by: req.body.received_by || req.user.full_name,
        notes: `স্টক বিক্রি: ${item.name} ${Math.abs(qty)} ${item.unit}${notes ? ` — ${notes}` : ''}`,
      }, req.user.id, conn);
      paymentId = payment.id;
    }

    await svc.create(getEntity('StockAdjustment'), {
      stock_id: item.id,
      stock_name: item.name,
      date: day,
      quantity: qty,
      type,
      rate,
      amount,
      payment_id: paymentId,
      reason: reason || STOCK_TYPES[type],
      notes: notes || '',
    }, req.user.id, conn);
    const [rows] = await conn.execute('SELECT * FROM stock_items WHERE id = ?', [item.id]);
    return rows[0];
  });
  res.json(svc.serialize(getEntity('StockItem'), result));
});

// ---------------- Quotations ----------------

const nextQuote = asyncH(async (_req, res) => {
  res.json({ quote_number: await orders.nextQuoteNumber() });
});

const createQuotation = asyncH(async (req, res) => {
  const data = await quoteTotals({ ...req.body });
  if (!data.quote_number) data.quote_number = await orders.nextQuoteNumber();
  res.status(201).json(await svc.create(getEntity('Quotation'), data, req.user.id));
});

/** Correct a quotation; items and totals are recomputed like on create. */
const updateQuotation = asyncH(async (req, res) => {
  const Quotation = getEntity('Quotation');
  const before = await svc.get(Quotation, req.params.id);
  const data = await quoteTotals({ ...before, ...req.body });
  res.json(await svc.update(Quotation, req.params.id, data));
});

async function quoteTotals(input) {
  const data = { ...input };
  if (data.customer_id) {
    const [c] = await query('SELECT name, mobile FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
    data.customer_name = c ? c.name : '';
    data.customer_mobile = c ? c.mobile : '';
  }
  const items = Array.isArray(data.items) ? data.items
    : (() => { try { return JSON.parse(data.items_json || '[]'); } catch { return []; } })();
  // Same rule as an order line: বর্গফুট থাকলে দর × বর্গফুট, নয়তো দর × পিস।
  const subtotal = items.reduce((a, i) => a + orders.lineAmount(i), 0);
  let discount = Number(data.discount || 0);
  if (data.discount_type === 'Percent') discount = subtotal * (discount / 100);
  data.items_json = JSON.stringify(items);
  data.subtotal = Math.round(subtotal * 100) / 100;
  data.total = Math.round((subtotal - discount + Number(data.other_cost || 0)) * 100) / 100;
  delete data.items;
  return data;
}

/** Turn an accepted quotation into a real order. */
const convertQuotation = asyncH(async (req, res) => {
  const [q] = await query('SELECT * FROM quotations WHERE id = ? LIMIT 1', [req.params.id]);
  if (!q) throw notFound('কোটেশন পাওয়া যায়নি');
  if (q.status === 'Converted') throw badRequest('এই কোটেশন আগেই অর্ডারে রূপান্তরিত');

  const items = (() => { try { return JSON.parse(q.items_json || '[]'); } catch { return []; } })();
  const order = await orders.createOrder({
    customer_id: q.customer_id,
    order_date: new Date().toISOString().slice(0, 10),
    order_type: items[0]?.category || 'Thai Glass',
    description: q.notes || '',
    discount: Number(q.discount),
    discount_type: q.discount_type,
    other_cost: Number(q.other_cost),
    items_json: JSON.stringify(items),
    advance: 0,
  }, req.user);

  await svc.update(getEntity('Quotation'), q.id, { status: 'Converted' });
  res.status(201).json(order);
});

// ---------------- Salary ----------------

/** Expense category every staff advance is booked under. */
const ADVANCE_CATEGORY = 'স্টাফ অগ্রিম';

/**
 * Hand an advance to a staff member.
 *
 * One dated row in staff_advances, plus a matching expense so the cash leaving
 * the counter shows up in the খরচ ledger the same day — both in one
 * transaction, so an advance can never exist without its expense.
 */
const createStaffAdvance = asyncH(async (req, res) => {
  const StaffAdvance = getEntity('StaffAdvance');
  const Expense = getEntity('Expense');
  const amount = Number(req.body?.amount);
  if (!amount || amount <= 0) throw badRequest('অগ্রিমের পরিমাণ দিন');

  const [staff] = await query('SELECT * FROM staff WHERE id = ? LIMIT 1', [req.body.staff_id]);
  if (!staff) throw notFound('কর্মী পাওয়া যায়নি');

  const date = req.body.date || new Date().toISOString().slice(0, 10);
  const [year, month] = date.split('-').map(Number);

  const advance = await transaction(async (conn) => {
    const expense = await svc.create(Expense, {
      date,
      category: ADVANCE_CATEGORY,
      description: `${staff.name} — অগ্রিম`,
      amount,
      method: req.body.method || 'Cash',
      person: staff.name,
      branch_id: req.body.branch_id || '',
      notes: req.body.notes || '',
    }, req.user.id, conn);

    const row = await svc.create(StaffAdvance, {
      staff_id: staff.id,
      staff_name: staff.name,
      date,
      year,
      month,
      amount,
      method: req.body.method || 'Cash',
      expense_id: expense.id,
      notes: req.body.notes || '',
    }, req.user.id, conn);

    await orders.audit(conn, req.user, 'Staff advance paid', 'StaffAdvance', row.id, null,
      { staff: staff.name, amount });
    return row;
  });

  res.status(201).json(advance);
});

/** Correct an advance; its expense row is changed in the same transaction. */
const updateStaffAdvance = asyncH(async (req, res) => {
  const StaffAdvance = getEntity('StaffAdvance');
  const before = await svc.get(StaffAdvance, req.params.id);
  const amount = req.body.amount !== undefined ? Number(req.body.amount) : Number(before.amount);
  if (!amount || amount <= 0) throw badRequest('অগ্রিমের পরিমাণ দিন');

  let staff = { id: before.staff_id, name: before.staff_name };
  if (req.body.staff_id && req.body.staff_id !== before.staff_id) {
    [staff] = await query('SELECT id, name FROM staff WHERE id = ? LIMIT 1', [req.body.staff_id]);
    if (!staff) throw notFound('কর্মী পাওয়া যায়নি');
  }
  const date = req.body.date || before.date;
  const [year, month] = String(date).split('-').map(Number);
  const method = req.body.method || before.method;
  const notes = req.body.notes ?? before.notes;

  const saved = await transaction(async (conn) => {
    if (before.expense_id) {
      await svc.update(getEntity('Expense'), before.expense_id, {
        date, amount, method, notes, person: staff.name, description: `${staff.name} — অগ্রিম`,
      }, conn).catch(() => null);
    }
    const row = await svc.update(StaffAdvance, before.id, {
      staff_id: staff.id, staff_name: staff.name, date, year, month, amount, method, notes,
    }, conn);
    await orders.audit(conn, req.user, 'Staff advance updated', 'StaffAdvance', row.id,
      { amount: before.amount }, { amount });
    return row;
  });
  res.json(saved);
});

/** Removing an advance also removes the expense it booked. */
const deleteStaffAdvance = asyncH(async (req, res) => {
  const StaffAdvance = getEntity('StaffAdvance');
  const advance = await svc.get(StaffAdvance, req.params.id);

  await transaction(async (conn) => {
    if (advance.expense_id) {
      await conn.execute('DELETE FROM expenses WHERE id = ?', [advance.expense_id]);
    }
    await svc.remove(StaffAdvance, advance.id, conn);
    await orders.audit(conn, req.user, 'Staff advance deleted', 'StaffAdvance', advance.id,
      { staff: advance.staff_name, amount: advance.amount }, null);
  });

  res.json({ id: advance.id, deleted: true });
});

/**
 * Advances for one month (or a whole year when month is omitted):
 * every hand-out with its date, plus a per-staff total.
 */
const staffAdvanceReport = asyncH(async (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const month = req.query.month ? Number(req.query.month) : null;

  const rows = month
    ? await query(
      'SELECT * FROM staff_advances WHERE year = ? AND month = ? ORDER BY date, created_date',
      [year, month],
    )
    : await query(
      'SELECT * FROM staff_advances WHERE year = ? ORDER BY date, created_date', [year],
    );
  if (month) {
    rows.push(...await ledgerAdvances(year, month));
    rows.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  const byStaff = new Map();
  for (const r of rows) {
    const cur = byStaff.get(r.staff_id)
      || { staff_id: r.staff_id, staff_name: r.staff_name, count: 0, total: 0, months: {} };
    cur.count += 1;
    cur.total += Number(r.amount);
    cur.months[r.month] = (cur.months[r.month] || 0) + Number(r.amount);
    byStaff.set(r.staff_id, cur);
  }

  res.json({
    year,
    month,
    entries: rows.map((r) => ({ ...r, amount: Number(r.amount) })),
    by_staff: [...byStaff.values()].sort((a, b) => b.total - a.total),
    total: rows.reduce((a, r) => a + Number(r.amount), 0),
  });
});

/**
 * অগ্রিম typed straight into the খরচ ledger (category স্টাফ অগ্রিম) rather than
 * through the অগ্রিম tab. They have no staff_advances row, so they are matched
 * to a worker by the expense's person name.
 */
async function ledgerAdvances(year, month) {
  const rows = await query(
    `SELECT e.id, e.date, e.amount, e.method, e.notes, s.id AS staff_id, s.name AS staff_name
       FROM expenses e
       JOIN staff s ON TRIM(s.name) = TRIM(e.person)
      WHERE e.category = ? AND e.archived = 0
        AND YEAR(e.date) = ? AND MONTH(e.date) = ?
        AND NOT EXISTS (SELECT 1 FROM staff_advances a WHERE a.expense_id = e.id)
      ORDER BY e.date, e.created_date`,
    [ADVANCE_CATEGORY, year, month],
  );
  return rows.map((r) => ({ ...r, year, month, amount: Number(r.amount), source: 'expense' }));
}

/** Advances taken by each staff member in one month, keyed by staff id. */
async function advanceTotals(year, month) {
  const [rows, extra] = await Promise.all([
    query(
      `SELECT staff_id, COALESCE(SUM(amount), 0) AS total
         FROM staff_advances WHERE year = ? AND month = ? GROUP BY staff_id`,
      [year, month],
    ),
    ledgerAdvances(year, month),
  ]);
  const totals = new Map(rows.map((r) => [r.staff_id, Number(r.total)]));
  for (const e of extra) totals.set(e.staff_id, (totals.get(e.staff_id) || 0) + e.amount);
  return totals;
}

/**
 * Salary sheet for one month: every active staff member with their entry,
 * defaults filled in from the staff record when no entry exists yet.
 *
 * The advance column is not typed in — it is the sum of the dated advances
 * actually handed out that month, so the sheet and the খরচ ledger can never
 * disagree.
 */
const salarySheet = asyncH(async (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const month = Number(req.query.month) || new Date().getMonth() + 1;
  const [staff, entries, setting, advances] = await Promise.all([
    query('SELECT * FROM staff WHERE active = 1 ORDER BY created_date'),
    query('SELECT * FROM salary_entries WHERE year = ? AND month = ?', [year, month]),
    query('SELECT lunch_rate FROM settings LIMIT 1'),
    advanceTotals(year, month),
  ]);
  const lunchRate = Number(setting[0]?.lunch_rate || 0);
  const byStaff = new Map(entries.map((e) => [e.staff_id, e]));

  res.json({
    year, month, lunch_rate: lunchRate,
    rows: staff.map((s) => {
      const e = byStaff.get(s.id);
      return {
        staff_id: s.id,
        staff_name: s.name,
        position: s.position,
        entry_id: e?.id || null,
        base_salary_snapshot: Number(e?.base_salary_snapshot ?? s.base_salary),
        duty_days: Number(e?.duty_days ?? 0),
        absent_days: Number(e?.absent_days ?? 0),
        friday_count: Number(e?.friday_count ?? 0),
        lunch_days: Number(e?.lunch_days ?? 0),
        lunch_allowance: Number(e?.lunch_allowance ?? 0),
        advance: advances.get(s.id) || 0,
        owner_due: Number(e?.owner_due ?? 0),
        previous_due: Number(e?.previous_due ?? 0),
        net_payment: Number(e?.net_payment ?? 0),
        due_amount: Number(e?.due_amount ?? 0),
      };
    }),
  });
});

/** Upsert the whole month's sheet in one request. */
const saveSalarySheet = asyncH(async (req, res) => {
  const SalaryEntry = getEntity('SalaryEntry');
  const { year, month, rows } = req.body || {};
  if (!year || !month || !Array.isArray(rows)) throw badRequest('year, month ও rows দিন');

  const [setting] = await query('SELECT lunch_rate FROM settings LIMIT 1');
  const lunchRate = Number(setting?.lunch_rate || 0);
  // Advances come from the dated hand-outs, never from the submitted sheet.
  const advances = await advanceTotals(Number(year), Number(month));

  const saved = await transaction(async (conn) => {
    const out = [];
    for (const row of rows) {
      const base = Number(row.base_salary_snapshot || 0);
      const lunch = Number(row.lunch_days || 0) * lunchRate;
      const advance = advances.get(row.staff_id) || 0;
      const net = base + lunch
        - advance
        - Number(row.owner_due || 0)
        + Number(row.previous_due || 0);
      const payload = {
        staff_id: row.staff_id,
        staff_name: row.staff_name,
        position: row.position,
        year: Number(year),
        month: Number(month),
        base_salary_snapshot: base,
        duty_days: Number(row.duty_days || 0),
        absent_days: Number(row.absent_days || 0),
        friday_count: Number(row.friday_count || 0),
        lunch_days: Number(row.lunch_days || 0),
        lunch_allowance: lunch,
        advance,
        owner_due: Number(row.owner_due || 0),
        previous_due: Number(row.previous_due || 0),
        net_payment: Math.round(net * 100) / 100,
        due_amount: Number(row.due_amount || 0),
      };
      const [existing] = await conn.execute(
        'SELECT id FROM salary_entries WHERE staff_id = ? AND year = ? AND month = ? LIMIT 1',
        [row.staff_id, year, month],
      );
      out.push(existing.length
        ? await svc.update(SalaryEntry, existing[0].id, payload, conn)
        : await svc.create(SalaryEntry, payload, req.user.id, conn));
    }
    return out;
  });
  res.json({ year: Number(year), month: Number(month), rows: saved });
});

// ---------------- Price lists ----------------

/** Everything the calculators and the order form need, in one round trip. */
const priceCatalog = asyncH(async (_req, res) => {
  const [profile, ss, glass, accessory, labour] = await Promise.all([
    query('SELECT * FROM aluminium_profiles WHERE active = 1 ORDER BY profile_name'),
    query('SELECT * FROM ss_materials WHERE active = 1 ORDER BY material_name'),
    query('SELECT * FROM glass_prices WHERE active = 1 ORDER BY glass_type'),
    query('SELECT * FROM accessories WHERE active = 1 ORDER BY name'),
    query('SELECT * FROM labour_settings WHERE active = 1 ORDER BY label'),
  ]);
  res.json({ profile, ss, glass, accessory, labour });
});

module.exports = {
  nextNumber, createOrder, updateOrder, orderDetail, updateOrderStatus,
  createPayment, updatePayment, deletePayment, paymentReceipt,
  createCustomer, updateCustomer, customerDetail,
  createPurchase, updatePurchase, supplierDetail, createSupplierPayment, deleteSupplierPayment,
  supplierDueList,
  loanDetail, createLoanTxn, updateLoanTxn, deleteLoanTxn, updateQuotation,
  partySummary, partyDetail, manageExpenseCategory,
  createStockItem, adjustStock,
  nextQuote, createQuotation, convertQuotation,
  salarySheet, saveSalarySheet,
  createStaffAdvance, updateStaffAdvance, deleteStaffAdvance, staffAdvanceReport,
  priceCatalog, ADVANCE_CATEGORY,
};
