import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, ShoppingCart, Download, Trash2, Pencil } from 'lucide-react';
import { Purchase, Purchases as PurchasesApi, Supplier } from '@/api/entities';
import {
  Button, Loading, ErrorState, EmptyState, Select, Input, Dialog, Field,
  Textarea, ConfirmDialog,
} from '@/components/ui';
import { useToast } from '@/components/ui/toast';
import { PageHeader, SearchInput, DataTable, StatCard, UNITS } from '@/components/shared';
import { bnDate, downloadCsv, isoDate, money, num, sum, parseJson } from '@/lib/utils';
import { useSettings } from '@/hooks/useSettings';

export default function Purchases() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { currency } = useSettings();

  const [search, setSearch] = useState('');
  const [supplier, setSupplier] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);

  const { data: purchases = [], isLoading, error, refetch } = useQuery({
    queryKey: ['purchases'], queryFn: () => Purchase.list('-date', 1000),
  });
  const { data: suppliers = [] } = useQuery({
    queryKey: ['suppliers'], queryFn: () => Supplier.list('name'),
  });

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return purchases.filter((p) => {
      if (supplier && p.supplier_id !== supplier) return false;
      if (!term) return true;
      return [p.material, p.supplier_name, p.notes]
        .some((v) => String(v || '').toLowerCase().includes(term));
    });
  }, [purchases, search, supplier]);

  if (isLoading) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={refetch} />;

  return (
    <div>
      <PageHeader
        title="ক্রয়"
        print
        subtitle={`${filtered.length} টি ক্রয়`}
        actions={
          <>
            <Button
              variant="outline" size="sm"
              onClick={() => downloadCsv('purchases', filtered, [
                { key: 'date', label: 'Date' },
                { key: 'supplier_name', label: 'Supplier' },
                { key: 'material', label: 'Material' },
                { key: 'quantity', label: 'Qty' },
                { key: 'unit', label: 'Unit' },
                { key: 'unit_cost', label: 'Unit cost' },
                { key: 'total_cost', label: 'Total' },
                { key: 'paid', label: 'Paid' },
                { key: 'due', label: 'Due' },
              ])}
            >
              <Download className="h-4 w-4" /> CSV
            </Button>
            <Button size="sm" onClick={() => setFormOpen(true)}>
              <Plus className="h-4 w-4" /> নতুন ক্রয়
            </Button>
          </>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="মোট ক্রয়" value={sum(filtered, 'total_cost')} currency={currency} tone="primary" icon={ShoppingCart} />
        <StatCard label="পরিশোধ" value={sum(filtered, 'paid')} currency={currency} tone="success" />
        <StatCard label="বাকি" value={sum(filtered, 'due')} currency={currency} tone="danger" />
        <StatCard label="এন্ট্রি" value={filtered.length} currency={false} tone="info" />
      </div>

      <div className="mb-3 flex flex-col gap-2 sm:flex-row">
        <SearchInput value={search} onChange={setSearch} placeholder="ম্যাটেরিয়াল বা সরবরাহকারী…" className="flex-1" />
        <Select value={supplier} onChange={(e) => setSupplier(e.target.value)} className="sm:w-56">
          <option value="">সব সরবরাহকারী</option>
          {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
      </div>

      <DataTable
        columns={[
          { key: 'date', label: 'তারিখ', render: (p) => bnDate(p.date) },
          { key: 'material', label: 'ম্যাটেরিয়াল', render: (p) => (
            <span className="font-medium">{p.material || '—'}</span>
          ) },
          { key: 'supplier_name', label: 'সরবরাহকারী', render: (p) => p.supplier_name || '—' },
          { key: 'quantity', label: 'পরিমাণ', align: 'right', render: (p) => {
            const n = parseJson(p.items_json, []).length;
            return n > 1 ? `${n} আইটেম` : `${p.quantity} ${p.unit}`;
          } },
          { key: 'unit_cost', label: 'দর', align: 'right', render: (p) => (
            parseJson(p.items_json, []).length > 1 ? '—' : money(p.unit_cost, currency)
          ) },
          { key: 'total_cost', label: 'মোট', align: 'right', render: (p) => (
            <span className="num font-medium">{money(p.total_cost, currency)}</span>
          ) },
          { key: 'due', label: 'বাকি', align: 'right', render: (p) => (
            <span className={p.due > 0 ? 'num text-destructive' : 'num text-muted-foreground'}>
              {money(p.due, currency)}
            </span>
          ) },
          { key: 'actions', label: '', align: 'right', render: (p) => (
            <span className="no-print flex justify-end gap-1">
              <Button
                variant="ghost" size="icon"
                onClick={(e) => { e.stopPropagation(); setEditing(p); }}
                aria-label="সম্পাদনা"
              >
                <Pencil className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost" size="icon"
                onClick={(e) => { e.stopPropagation(); setDeleteTarget(p); }}
                aria-label="মুছুন"
              >
                <Trash2 className="h-4 w-4 text-destructive" />
              </Button>
            </span>
          ) },
        ]}
        rows={filtered}
        onRowClick={(p) => p.supplier_id && navigate(`/suppliers/${p.supplier_id}`)}
        empty={
          <EmptyState
            icon={ShoppingCart}
            title="কোনো ক্রয় নেই"
            action={<Button size="sm" onClick={() => setFormOpen(true)}><Plus className="h-4 w-4" /> নতুন ক্রয়</Button>}
          />
        }
        mobileCard={(p) => (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{p.material || '—'}</span>
              <span className="num font-semibold">{money(p.total_cost, currency)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              {[bnDate(p.date), p.supplier_name, `${p.quantity} ${p.unit}`].filter(Boolean).join(' · ')}
            </p>
            {p.due > 0 && (
              <p className="num text-xs font-semibold text-destructive">বাকি {money(p.due, currency)}</p>
            )}
          </div>
        )}
      />

      <PurchaseDialog
        open={formOpen || Boolean(editing)}
        purchase={editing}
        onClose={() => { setFormOpen(false); setEditing(null); }}
        suppliers={suppliers}
        onSaved={() => {
          setFormOpen(false);
          setEditing(null);
          queryClient.invalidateQueries({ queryKey: ['daily'] });
          queryClient.invalidateQueries({ queryKey: ['purchases'] });
          queryClient.invalidateQueries({ queryKey: ['dashboard'] });
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="ক্রয় মুছবেন?"
        message={`${deleteTarget?.material} — ${money(deleteTarget?.total_cost, currency)}`}
        onConfirm={async () => {
          await Purchase.delete(deleteTarget.id);
          queryClient.invalidateQueries({ queryKey: ['purchases'] });
          toast({ title: 'ক্রয় মুছে ফেলা হয়েছে' });
        }}
      />
    </div>
  );
}

const blankItem = () => ({ name: '', quantity: '', unit: 'ft', rate: '' });

const blankPurchase = () => ({
  supplier_id: '', date: isoDate(), items: [blankItem()],
  paid: 0, notes: '', branch_id: '',
});

// বিদ্যমান ক্রয় → ফর্মের আইটেম তালিকা। পুরনো একক-আইটেম ক্রয়ও সম্পাদনা করা যায়।
function seedItems(purchase) {
  const saved = parseJson(purchase?.items_json, []);
  if (saved.length) {
    return saved.map((it) => ({
      name: it.name || '', quantity: it.quantity ?? '',
      unit: it.unit || 'ft', rate: it.rate ?? '',
    }));
  }
  return [{
    name: purchase?.material || '', quantity: purchase?.quantity ?? '',
    unit: purchase?.unit || 'ft', rate: purchase?.unit_cost ?? '',
  }];
}

function PurchaseDialog({ open, onClose, suppliers, onSaved, purchase }) {
  const { toast } = useToast();
  const { currency, branches } = useSettings();
  const [form, setForm] = useState(blankPurchase);
  const [busy, setBusy] = useState(false);
  const isEdit = Boolean(purchase?.id);

  // Opening a different purchase (or a new one) re-seeds the form.
  const key = open ? purchase?.id || 'new' : null;
  const [lastKey, setLastKey] = useState(null);
  if (key !== lastKey) {
    setLastKey(key);
    if (open) {
      setForm(isEdit ? {
        ...blankPurchase(),
        supplier_id: purchase.supplier_id || '', branch_id: purchase.branch_id || '',
        date: isoDate(purchase.date), paid: purchase.paid ?? 0,
        notes: purchase.notes || '', items: seedItems(purchase),
      } : blankPurchase());
    }
  }

  const set = (k, value) => setForm((f) => ({ ...f, [k]: value }));
  const setItem = (i, k, value) => setForm((f) => ({
    ...f, items: f.items.map((it, idx) => (idx === i ? { ...it, [k]: value } : it)),
  }));
  const addItem = () => setForm((f) => ({ ...f, items: [...f.items, blankItem()] }));
  const removeItem = (i) => setForm((f) => ({
    ...f, items: f.items.length > 1 ? f.items.filter((_, idx) => idx !== i) : f.items,
  }));

  const lineTotal = (it) => num(it.quantity) * num(it.rate);
  const total = sum(form.items, lineTotal);

  async function save() {
    const items = form.items
      .map((it) => ({ ...it, name: it.name.trim() }))
      .filter((it) => it.name || num(it.quantity) || num(it.rate));
    if (!items.length || items.some((it) => !it.name)) {
      toast({ title: 'প্রতিটি আইটেমের নাম দিন', variant: 'destructive' });
      return;
    }
    setBusy(true);
    try {
      const payload = {
        supplier_id: form.supplier_id, date: form.date, branch_id: form.branch_id,
        paid: num(form.paid), notes: form.notes, items,
      };
      if (isEdit) await PurchasesApi.update(purchase.id, payload);
      else await PurchasesApi.create(payload);
      toast({ title: isEdit ? 'ক্রয় সংশোধন হয়েছে' : 'ক্রয় সংরক্ষিত হয়েছে' });
      onSaved();
    } catch (err) {
      toast({ title: 'সংরক্ষণ করা যায়নি', description: err.message, variant: 'destructive' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={isEdit ? 'ক্রয় সম্পাদনা' : 'নতুন ক্রয়'}
      size="lg"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>বাতিল</Button>
          <Button loading={busy} onClick={save}>সংরক্ষণ</Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="সরবরাহকারী">
          <Select value={form.supplier_id} onChange={(e) => set('supplier_id', e.target.value)}>
            <option value="">নির্বাচন করুন</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Field>
        <Field label="তারিখ">
          <Input type="date" value={form.date} onChange={(e) => set('date', e.target.value)} />
        </Field>

        <div className="sm:col-span-2">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-sm font-medium">আইটেম</span>
            <Button type="button" variant="outline" size="sm" onClick={addItem}>
              <Plus className="h-4 w-4" /> আইটেম যোগ
            </Button>
          </div>
          <div className="space-y-2">
            {form.items.map((it, i) => (
              <div key={i} className="grid grid-cols-[1fr_auto] items-start gap-2 rounded-lg border p-2 sm:grid-cols-[2fr_1fr_1fr_1fr_auto]">
                <Input
                  placeholder="ম্যাটেরিয়াল / আইটেম"
                  value={it.name}
                  onChange={(e) => setItem(i, 'name', e.target.value)}
                  autoFocus={i === 0}
                />
                <Input
                  type="number" step="0.01" min="0" placeholder="পরিমাণ"
                  value={it.quantity} onChange={(e) => setItem(i, 'quantity', e.target.value)}
                />
                <Select value={it.unit} onChange={(e) => setItem(i, 'unit', e.target.value)}>
                  {UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                  <option value="pc">pc</option>
                </Select>
                <Input
                  type="number" step="0.01" min="0" placeholder="দর"
                  value={it.rate} onChange={(e) => setItem(i, 'rate', e.target.value)}
                />
                <div className="flex items-center gap-1">
                  <span className="num hidden w-20 text-right text-sm text-muted-foreground sm:inline">
                    {money(lineTotal(it), currency)}
                  </span>
                  <Button
                    type="button" variant="ghost" size="icon" aria-label="আইটেম মুছুন"
                    disabled={form.items.length === 1}
                    onClick={() => removeItem(i)}
                  >
                    <Trash2 className="h-4 w-4 text-destructive" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <Field label="পরিশোধ">
          <Input
            type="number" step="0.01" min="0" value={form.paid}
            onChange={(e) => set('paid', e.target.value)}
          />
        </Field>
        <Field label="শাখা">
          <Select value={form.branch_id} onChange={(e) => set('branch_id', e.target.value)}>
            <option value="">নির্বাচন করুন</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <Field label="মোট">
          <Input readOnly className="num bg-muted" value={money(total, currency)} />
        </Field>
        <Field label="বাকি">
          <Input readOnly className="num bg-muted" value={money(total - num(form.paid), currency)} />
        </Field>
        <Field label="নোট" className="sm:col-span-2">
          <Textarea value={form.notes} onChange={(e) => set('notes', e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}
