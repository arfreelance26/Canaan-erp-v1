import 'package:flutter/material.dart';

import '../motion.dart';
import '../theme.dart';
import 'expense_entry_page.dart';
import 'expense_payments_sheet.dart';
import 'expenses_service.dart';
import 'trip_service.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);

/// "12345" -> "12,345" (Indian grouping: 1,23,456).
String rupees(int v) {
  final s = v.toString();
  if (s.length <= 3) return s;
  final last3 = s.substring(s.length - 3);
  var rest = s.substring(0, s.length - 3);
  final parts = <String>[];
  while (rest.length > 2) {
    parts.insert(0, rest.substring(rest.length - 2));
    rest = rest.substring(0, rest.length - 2);
  }
  if (rest.isNotEmpty) parts.insert(0, rest);
  return '${parts.join(',')},$last3';
}

/// Update Expenses: the 7 expenses as big cards with the total so far, then
/// Other Expenses (Food, Accommodation, Personal, picked from a small box).
/// Tapping one opens the number pad for ONE payment; the app adds them up.
class UpdateExpensesPage extends StatefulWidget {
  const UpdateExpensesPage({super.key, required this.trip, required this.service, this.onLoggedOut});

  final DriverTrip trip;
  final ExpensesService service;
  final VoidCallback? onLoggedOut;

  @override
  State<UpdateExpensesPage> createState() => _UpdateExpensesPageState();
}

class _UpdateExpensesPageState extends State<UpdateExpensesPage> {
  TripExpenses? _data;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _error = null);
    try {
      final d = await widget.service.load(widget.trip.tripId);
      if (mounted) setState(() => _data = d);
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't load the expenses."));
    }
  }

  Future<void> _open(ExpenseKind k) async {
    final updated = await Navigator.of(context).push<TripExpenses>(
      MaterialPageRoute(
        builder: (_) => ExpenseEntryPage(
          trip: widget.trip,
          kind: k,
          service: widget.service,
          start: _data!,
          onLoggedOut: widget.onLoggedOut,
        ),
      ),
    );
    if (!mounted) return;
    if (updated != null) {
      setState(() => _data = updated);
    } else {
      await _load(); // a payment may have been changed there
    }
  }

  /// Pencil: one payment -> straight to the number pad with its amount;
  /// several -> the list first, to pick which one.
  Future<void> _edit(ExpenseKind k) async {
    final mine = _data!.payments.where((p) => p.kind == k.key).toList();
    if (mine.length == 1) {
      final updated = await Navigator.of(context).push<TripExpenses>(
        MaterialPageRoute(
          builder: (_) => ExpenseEntryPage(
            trip: widget.trip,
            kind: k,
            service: widget.service,
            start: _data!,
            editing: mine.single,
            onLoggedOut: widget.onLoggedOut,
          ),
        ),
      );
      if (updated != null && mounted) setState(() => _data = updated);
      return;
    }
    final updated = await showExpensePayments(
      context,
      trip: widget.trip,
      kind: k,
      service: widget.service,
      data: _data!,
      onLoggedOut: widget.onLoggedOut,
    );
    if (updated != null && mounted) setState(() => _data = updated);
  }

  @override
  Widget build(BuildContext context) {
    final d = _data;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          tr('Update Expenses'),
          style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ),
      body: SafeArea(
        child: Swap(
          child: d == null && _error == null
              ? const Center(
                  key: ValueKey('loading'),
                  child: CircularProgressIndicator(color: kNavy),
                )
              : d == null
              ? KeyedSubtree(key: const ValueKey('problem'), child: _problem())
              : RefreshIndicator(
                  key: const ValueKey('list'),
                  color: kNavy,
                  onRefresh: _load,
                  child: ListView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
                    // The panel, then each row a moment after the one above (user, 2026-12-20).
                    children: [
                      Reveal(child: _hero(d)),
                      const SizedBox(height: 16),
                      // Rows follow the content: short names in pairs, long ones full width.
                      Reveal(index: 1, child: _pair('port_pass', 'weight_sheet', d)),
                      _gap,
                      Reveal(index: 2, child: _wide('mamol', d)),
                      _gap,
                      Reveal(index: 3, child: _wide('traffic_rto', d)),
                      _gap,
                      Reveal(index: 4, child: _pair('lift_on_off', 'crane_operator', d)),
                      _gap,
                      Reveal(index: 5, child: _wide('parking', d)),
                      _gap,
                      Reveal(index: 6, child: _otherTile(d)),
                    ],
                  ),
                ),
        ),
      ),
    );
  }

  static const _gap = SizedBox(height: 12);

  /// Other Expenses: picks Food, Accommodation or Personal in a small box,
  /// then the number pad as usual.
  Future<void> _pickOther() async {
    final d = _data!;
    const kinds = otherExpenseKinds;
    final picked = await showAppDialog<ExpenseKind>(
      context: context,
      builder: (context) => AlertDialog(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              tr('Other Expenses'),
              style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: kNavy),
            ),
            const SizedBox(height: 6),
            Text(
              tr('What did you pay for?'),
              style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w400, color: _muted),
            ),
          ],
        ),
        contentPadding: const EdgeInsets.fromLTRB(20, 20, 20, 8),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final (i, k) in kinds.indexed) ...[
              if (i > 0) const SizedBox(height: 14),
              Reveal(index: i, offset: 8, child: _otherChoice(context, k, d.totals[k.key] ?? 0)),
            ],
          ],
        ),
        actionsPadding: const EdgeInsets.fromLTRB(20, 4, 20, 14),
        actions: [
          TextButton(
            key: const Key('other-cancel'),
            onPressed: () => Navigator.of(context).pop(),
            style: TextButton.styleFrom(foregroundColor: _muted),
            child: Text(tr('CANCEL'), style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
          ),
        ],
      ),
    );
    if (picked == null || !mounted) return;
    return _open(picked);
  }

  /// One warm button in the Other Expenses box: icon chip, the name in
  /// capitals, what's been paid on it so far, an arrow.
  Widget _otherChoice(BuildContext context, ExpenseKind k, int total) {
    final c = k.color;
    final radius = BorderRadius.circular(18);
    return Pressable(
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: radius,
          boxShadow: [BoxShadow(color: c.withValues(alpha: 0.10), blurRadius: 10, offset: const Offset(0, 3))],
        ),
        child: Material(
          color: Color.alphaBlend(c.withValues(alpha: 0.07), Colors.white),
          shape: RoundedRectangleBorder(
            borderRadius: radius,
            side: BorderSide(color: c.withValues(alpha: 0.24)),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            key: Key('other-${k.key}'),
            onTap: () => Navigator.of(context).pop(k),
            splashColor: c.withValues(alpha: 0.12),
            highlightColor: c.withValues(alpha: 0.06),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 16, 16, 16),
              child: Row(
                children: [
                  Container(
                    width: 50,
                    height: 50,
                    decoration: BoxDecoration(
                      color: c.withValues(alpha: 0.14),
                      borderRadius: BorderRadius.circular(15),
                    ),
                    child: Icon(k.icon, color: c, size: 25),
                  ),
                  const SizedBox(width: 16),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        // Long names (ACCOMMODATION) shrink a little rather than touch the arrow.
                        FittedBox(
                          fit: BoxFit.scaleDown,
                          alignment: Alignment.centerLeft,
                          child: Text(
                            notEnglish ? tr(k.name) : tr(k.name).toUpperCase(),
                            maxLines: 1,
                            style: TextStyle(
                              fontSize: 15.5,
                              fontWeight: FontWeight.w800,
                              color: kNavy,
                              letterSpacing: notEnglish ? 0 : 1.0,
                            ),
                          ),
                        ),
                        if (total > 0) ...[
                          const SizedBox(height: 4),
                          Text(
                            tr('₹{amount} so far', {'amount': rupees(total)}),
                            style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: c),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(width: 10),
                  Icon(Icons.arrow_forward_rounded, size: 20, color: c.withValues(alpha: 0.55)),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// The Other Expenses card: tap it to add (Food, Accommodation or
  /// Personal); below, one line for each that has payments, with its total
  /// and its own pencil (user, 2026-12-21).
  Widget _otherTile(TripExpenses d) {
    const c = otherExpensesColor;
    final paid = otherExpenseKinds.where((k) => (d.totals[k.key] ?? 0) > 0).toList();
    final header = Row(
      children: [
        Container(
          width: 52,
          height: 52,
          decoration: BoxDecoration(
            color: Color.alphaBlend(c.withValues(alpha: 0.16), Colors.white),
            borderRadius: BorderRadius.circular(16),
          ),
          child: const Icon(Icons.receipt_long_rounded, color: c, size: 27),
        ),
        const SizedBox(width: 14),
        Expanded(
          child: Text(
            tr('Other Expenses'),
            style: const TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700, color: kNavy, height: 1.2),
          ),
        ),
        if (d.canAdd)
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(
              color: Colors.white,
              shape: BoxShape.circle,
              border: Border.all(color: c.withValues(alpha: 0.25)),
            ),
            child: const Icon(Icons.add_rounded, color: c, size: 22),
          ),
      ],
    );
    return Pressable(
      enabled: d.canAdd,
      child: Material(
        color: Color.alphaBlend(c.withValues(alpha: 0.06), Colors.white),
        borderRadius: BorderRadius.circular(24),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          key: const Key('expense-other'),
          onTap: d.canAdd ? _pickOther : null,
          splashColor: c.withValues(alpha: 0.12),
          highlightColor: c.withValues(alpha: 0.06),
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: SmoothSize(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  header,
                  if (paid.isNotEmpty) ...[
                    const SizedBox(height: 14),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.75),
                        borderRadius: BorderRadius.circular(16),
                      ),
                      child: Column(
                        children: [
                          for (final (i, k) in paid.indexed) ...[
                            if (i > 0) Divider(height: 1, color: c.withValues(alpha: 0.12)),
                            _otherLine(k, d),
                          ],
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// "Food   ₹ 125   (pencil)" under Other Expenses.
  Widget _otherLine(ExpenseKind k, TripExpenses d) {
    final total = d.totals[k.key] ?? 0;
    final count = d.counts[k.key] ?? 0;
    return Padding(
      key: Key('other-line-${k.key}'),
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: [
          Icon(k.icon, color: k.color, size: 21),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              tr(k.name),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: kNavy),
            ),
          ),
          const SizedBox(width: 8),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                '₹ ${rupees(total)}',
                key: Key('expense-total-${k.key}'),
                style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: k.color),
              ),
              if (count > 1)
                Text(
                  tr('{n} times', {'n': count}),
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: k.color.withValues(alpha: 0.8)),
                ),
            ],
          ),
          if (d.canAdd) ...[
            const SizedBox(width: 10),
            Material(
              color: Colors.white,
              shape: CircleBorder(side: BorderSide(color: k.color.withValues(alpha: 0.3))),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                key: Key('edit-${k.key}'),
                onTap: () => _edit(k),
                child: Tooltip(
                  message: tr('Edit'),
                  child: SizedBox(width: 38, height: 38, child: Icon(Icons.edit_outlined, color: k.color, size: 19)),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _problem() => Center(
    child: Padding(
      padding: const EdgeInsets.all(24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            _error!,
            textAlign: TextAlign.center,
            style: const TextStyle(color: _muted, fontSize: 14),
          ),
          const SizedBox(height: 12),
          TextButton(
            onPressed: _load,
            style: TextButton.styleFrom(foregroundColor: kNavy),
            child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
          ),
        ],
      ),
    ),
  );

  /// What this trip has cost so far, on a calm light panel.
  Widget _hero(TripExpenses d) {
    final t = widget.trip;
    const panel = Color(0xFFEEF2F7);
    const soft = Color(0xFF6B7A90);
    return Container(
      padding: const EdgeInsets.fromLTRB(22, 18, 22, 20),
      decoration: BoxDecoration(color: panel, borderRadius: BorderRadius.circular(26)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '${tidyPlace(t.origin)} → ${tidyPlace(t.destination)}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: kNavy),
          ),
          const SizedBox(height: 2),
          Text(t.tripId, style: const TextStyle(fontSize: 13, color: soft)),
          const SizedBox(height: 16),
          Text(tr('Spent on this trip'), style: TextStyle(fontSize: 14, color: soft)),
          const SizedBox(height: 2),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              const Text(
                '₹',
                style: TextStyle(fontSize: 28, fontWeight: FontWeight.w700, color: kGold),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  alignment: Alignment.centerLeft,
                  child: CountUp(
                    value: d.total.toDouble(),
                    format: (v) => rupees(v.round()),
                    textKey: const Key('expenses-total'),
                    style: const TextStyle(fontSize: 42, fontWeight: FontWeight.w800, color: kNavy, height: 1.1),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Text(
            d.canAdd
                ? tr('Tap an expense each time you pay.')
                : tr('This trip is not under way. Expenses are shown only.'),
            style: const TextStyle(fontSize: 13.5, color: soft),
          ),
        ],
      ),
    );
  }

  Widget _pair(String a, String b, TripExpenses d) => IntrinsicHeight(
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(child: _tile(expenseKind(a), d, wide: false)),
        const SizedBox(width: 12),
        Expanded(child: _tile(expenseKind(b), d, wide: false)),
      ],
    ),
  );

  Widget _wide(String key, TripExpenses d) => _tile(expenseKind(key), d, wide: true);

  /// One expense: tinted in its group colour, a solid icon, the names, and the
  /// money added so far (or a "+" inviting the first payment).
  Widget _tile(ExpenseKind k, TripExpenses d, {required bool wide}) {
    final total = d.totals[k.key] ?? 0;
    final count = d.counts[k.key] ?? 0;
    final icon = Container(
      width: 52,
      height: 52,
      decoration: BoxDecoration(
        color: Color.alphaBlend(k.color.withValues(alpha: 0.16), Colors.white),
        borderRadius: BorderRadius.circular(16),
      ),
      child: Icon(k.icon, color: k.color, size: 27),
    );
    final names = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          tr(k.name),
          style: const TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700, color: kNavy, height: 1.2),
        ),
      ],
    );
    final money = total > 0
        ? Column(
            key: ValueKey('money-$total'),
            crossAxisAlignment: wide ? CrossAxisAlignment.end : CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                '₹ ${rupees(total)}',
                key: Key('expense-total-${k.key}'),
                style: TextStyle(fontSize: 19, fontWeight: FontWeight.w800, color: k.color),
              ),
              Text(
                count == 1 ? tr('1 time') : tr('{n} times', {'n': count}),
                style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500, color: k.color.withValues(alpha: 0.8)),
              ),
            ],
          )
        : d.canAdd
        ? Container(
            key: const ValueKey('plus'),
            width: 34,
            height: 34,
            decoration: BoxDecoration(
              color: Colors.white,
              shape: BoxShape.circle,
              border: Border.all(color: k.color.withValues(alpha: 0.25)),
            ),
            child: Icon(Icons.add_rounded, color: k.color, size: 22),
          )
        : const SizedBox.shrink();
    // Wrong amount? Change or remove a payment while the trip is Started.
    final edit = total > 0 && d.canAdd
        ? Material(
            color: Colors.white,
            shape: CircleBorder(side: BorderSide(color: k.color.withValues(alpha: 0.3))),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              key: Key('edit-${k.key}'),
              onTap: () => _edit(k),
              child: Tooltip(
                message: tr('Edit'),
                child: SizedBox(width: 40, height: 40, child: Icon(Icons.edit_outlined, color: k.color, size: 20)),
              ),
            ),
          )
        : null;

    return Pressable(
      enabled: d.canAdd,
      child: Material(
        color: Color.alphaBlend(k.color.withValues(alpha: 0.06), Colors.white),
        borderRadius: BorderRadius.circular(24),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          key: Key('expense-${k.key}'),
          onTap: d.canAdd ? () => _open(k) : null,
          splashColor: k.color.withValues(alpha: 0.12),
          highlightColor: k.color.withValues(alpha: 0.06),
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: wide
                ? Row(
                    children: [
                      icon,
                      const SizedBox(width: 14),
                      Expanded(child: names),
                      const SizedBox(width: 10),
                      Swap(alignment: Alignment.centerRight, child: money),
                      if (edit != null) ...[const SizedBox(width: 10), PopIn(child: edit)],
                    ],
                  )
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          icon,
                          const Spacer(),
                          if (total == 0) money,
                          if (edit != null) PopIn(child: edit),
                        ],
                      ),
                      const SizedBox(height: 14),
                      names,
                      if (total > 0) ...[
                        const SizedBox(height: 10),
                        Swap(alignment: Alignment.centerLeft, child: money),
                      ],
                    ],
                  ),
          ),
        ),
      ),
    );
  }
}

/// "TUTICORIN" -> "Tuticorin" for the panel; mixed case left as typed.
String tidyPlace(String? place) {
  if (place == null || place.trim().isEmpty) return '—';
  if (place != place.toUpperCase()) return place;
  return place.toLowerCase().split(' ').map((w) => w.isEmpty ? w : w[0].toUpperCase() + w.substring(1)).join(' ');
}
