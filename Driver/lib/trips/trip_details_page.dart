import 'package:flutter/material.dart';

import '../motion.dart';
import '../theme.dart';
import 'expenses_service.dart';
import 'trip_card.dart';
import 'trip_service.dart';
import 'update_expenses_page.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);

/// One trip's details, view only: no customer, no freight money (user's choice).
/// The driver's own expenses on the trip are shown (user, 2026-12-15).
class TripDetailsPage extends StatefulWidget {
  const TripDetailsPage({
    super.key,
    required this.tripId,
    required this.service,
    required this.expenses,
    this.onLoggedOut,
    this.onExpensesChanged,
  });

  final String tripId;
  final TripService service;
  final ExpensesService expenses;
  final VoidCallback? onLoggedOut;

  /// Called after the driver added or removed a payment here.
  final VoidCallback? onExpensesChanged;

  @override
  State<TripDetailsPage> createState() => _TripDetailsPageState();
}

class _TripDetailsPageState extends State<TripDetailsPage> {
  DriverTrip? _trip;
  String? _error;
  TripExpenses? _spent;
  String? _spentError;
  final _open = <String>{}; // expenses whose payments are shown

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _error = null);
    try {
      final t = await widget.service.trip(widget.tripId);
      if (mounted) setState(() => _trip = t);
      await _loadSpent();
    } on TripProblem catch (e) {
      if (e.loggedOut) {
        widget.onLoggedOut?.call();
        if (mounted) Navigator.of(context).maybePop();
        return;
      }
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't load the trip."));
    }
  }

  Future<void> _loadSpent() async {
    try {
      final d = await widget.expenses.load(widget.tripId);
      if (mounted) {
        setState(() {
          _spent = d;
          _spentError = null;
        });
      }
    } on TripProblem catch (e) {
      if (mounted) setState(() => _spentError = e.message);
    } catch (_) {
      if (mounted) setState(() => _spentError = tr("Couldn't load the expenses."));
    }
  }

  Future<void> _updateExpenses(DriverTrip t) async {
    final before = _spent?.total;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => UpdateExpensesPage(trip: t, service: widget.expenses, onLoggedOut: widget.onLoggedOut),
      ),
    );
    await _loadSpent();
    if (_spent?.total != before || before == null) widget.onExpensesChanged?.call();
  }

  String _when(DateTime d) {
    final h = d.hour % 12 == 0 ? 12 : d.hour % 12;
    return '${d.day} ${monthShort(d.month)}, $h:${d.minute.toString().padLeft(2, '0')} ${d.hour < 12 ? 'AM' : 'PM'}';
  }

  /// The driver's own expenses on this trip, in the same soft style as Update
  /// Expenses: the total, then one tinted row per expense used. One payment
  /// shows when it was paid; several open up to show each payment.
  Widget _expensesCard(DriverTrip t) {
    final d = _spent;
    final used = d == null ? <ExpenseKind>[] : expenseKinds.where((k) => (d.totals[k.key] ?? 0) > 0).toList();
    return Container(
      key: const Key('trip-expenses'),
      padding: const EdgeInsets.fromLTRB(18, 18, 18, 18),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(26),
        border: Border.all(color: _line),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(tr('Spent on this trip'), style: TextStyle(fontSize: 14, color: _muted)),
          const SizedBox(height: 2),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              const Text(
                '₹',
                style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700, color: kGold),
              ),
              const SizedBox(width: 7),
              // Counts up to the total (user, 2026-12-20).
              if (d == null)
                const Text(
                  '–',
                  key: Key('trip-expenses-total'),
                  style: TextStyle(fontSize: 34, fontWeight: FontWeight.w800, color: kNavy, height: 1.15),
                )
              else
                CountUp(
                  value: d.total.toDouble(),
                  format: (v) => rupees(v.round()),
                  textKey: const Key('trip-expenses-total'),
                  style: const TextStyle(fontSize: 34, fontWeight: FontWeight.w800, color: kNavy, height: 1.15),
                ),
            ],
          ),
          const SizedBox(height: 14),
          if (d == null && _spentError == null)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 8),
              child: Center(
                child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: kNavy)),
              ),
            )
          else if (d == null)
            Text(_spentError!, style: const TextStyle(fontSize: 13.5, color: _muted))
          else if (used.isEmpty)
            Container(
              padding: const EdgeInsets.symmetric(vertical: 16),
              decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(18)),
              child: Text(
                tr('No expenses recorded.'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, color: _muted),
              ),
            )
          else
            for (var i = 0; i < used.length; i++) ...[
              if (i > 0) const SizedBox(height: 10),
              Reveal(key: ValueKey('line-${used[i].key}'), index: i, offset: 12, child: _expenseLine(used[i], d)),
            ],
          if (t.status == 'Started') ...[
            const SizedBox(height: 16),
            Pressable(
              child: OutlinedButton(
                key: const Key('details-update-expenses'),
                onPressed: () => _updateExpenses(t),
                style: OutlinedButton.styleFrom(
                  foregroundColor: kNavy,
                  side: const BorderSide(color: kNavy, width: 1.4),
                  minimumSize: const Size.fromHeight(52),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
                ),
                child: Text(
                  tr('UPDATE EXPENSES'),
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.2),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _expenseLine(ExpenseKind k, TripExpenses d) {
    final payments = d.payments.where((p) => p.kind == k.key).toList();
    final many = payments.length > 1;
    final open = many && _open.contains(k.key);
    final subtitle = many
        ? tr('{n} payments', {'n': payments.length})
        : payments.isEmpty
        ? ''
        : tr('Paid {when}', {'when': _when(payments.single.at)}) +
              (payments.single.edited ? ' · ${tr('changed')}' : '');
    return Material(
      color: Color.alphaBlend(k.color.withValues(alpha: 0.06), Colors.white),
      borderRadius: BorderRadius.circular(20),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        key: Key('trip-expense-${k.key}'),
        onTap: many ? () => setState(() => open ? _open.remove(k.key) : _open.add(k.key)) : null,
        splashColor: k.color.withValues(alpha: 0.12),
        highlightColor: k.color.withValues(alpha: 0.06),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(
                      color: Color.alphaBlend(k.color.withValues(alpha: 0.16), Colors.white),
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: Icon(k.icon, color: k.color, size: 23),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          k.name,
                          style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: kNavy),
                        ),
                        const SizedBox(height: 2),
                        Text(subtitle, style: const TextStyle(fontSize: 12.5, color: _muted)),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    '₹ ${rupees(d.totals[k.key] ?? 0)}',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: k.color),
                  ),
                  if (many)
                    Padding(
                      padding: const EdgeInsets.only(left: 2),
                      child: AnimatedRotation(
                        turns: open ? 0.5 : 0,
                        duration: Motion.medium,
                        curve: Motion.curve,
                        child: Icon(Icons.expand_more_rounded, color: k.color.withValues(alpha: 0.7), size: 22),
                      ),
                    ),
                ],
              ),
              SmoothSize(
                child: !open
                    ? const SizedBox(width: double.infinity)
                    : Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          const SizedBox(height: 10),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
                            decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(14)),
                            child: Column(
                              children: [
                                for (var i = 0; i < payments.length; i++) ...[
                                  if (i > 0) Divider(height: 1, color: k.color.withValues(alpha: 0.12)),
                                  Padding(
                                    padding: const EdgeInsets.symmetric(vertical: 10),
                                    child: Row(
                                      children: [
                                        Expanded(
                                          child: Text(
                                            '${_when(payments[i].at)}${payments[i].edited ? ' · ${tr('changed')}' : ''}',
                                            style: const TextStyle(fontSize: 13.5, color: _muted),
                                          ),
                                        ),
                                        Text(
                                          '₹ ${rupees(payments[i].amount)}',
                                          style: const TextStyle(
                                            fontSize: 15,
                                            fontWeight: FontWeight.w700,
                                            color: kNavy,
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          ),
                        ],
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = _trip;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          widget.tripId,
          style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ),
      body: RefreshIndicator(
        color: kNavy,
        onRefresh: _load,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
          children: [
            if (t == null && _error == null)
              const Padding(
                padding: EdgeInsets.only(top: 80),
                child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
              )
            else if (t == null)
              Padding(
                padding: const EdgeInsets.only(top: 60),
                child: Column(
                  children: [
                    Text(
                      _error!,
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 14, color: _muted),
                    ),
                    TextButton(
                      onPressed: _load,
                      style: TextButton.styleFrom(foregroundColor: kNavy),
                      child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
                    ),
                  ],
                ),
              )
            else ...[
              Reveal(child: _card(t)),
              const SizedBox(height: 16),
              Reveal(index: 1, child: SmoothSize(child: _expensesCard(t))),
            ],
          ],
        ),
      ),
    );
  }

  Widget _card(DriverTrip t) {
    final facts = <(String, String)>[
      (tr('Truck No'), t.truck ?? '—'),
      (tr('Scheduled Trip Date'), t.scheduledDate == null ? '—' : longDate(t.scheduledDate!)),
      (tr('Category'), t.category == null ? '—' : tidyText(t.category!)),
      (tr('Cargo'), t.cargo == null ? '—' : tidyText(t.cargo!)),
      (tr('Container'), t.containerSize == null ? '—' : shortSize(t.containerSize!)),
      (tr('Container No'), t.containers.isEmpty ? '—' : t.containers.join('\n')),
    ];
    return Container(
      padding: const EdgeInsets.fromLTRB(20, 18, 20, 22),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: _line),
        boxShadow: [
          BoxShadow(color: kNavy.withValues(alpha: 0.07), blurRadius: 24, offset: const Offset(0, 10)),
          BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Container(
                width: 8,
                height: 8,
                decoration: BoxDecoration(color: statusColor(t.status), shape: BoxShape.circle),
              ),
              const SizedBox(width: 8),
              Text(
                trStatus(t.status),
                key: const Key('trip-status'),
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: statusColor(t.status)),
              ),
            ],
          ),
          const SizedBox(height: 20),
          _place(tr('From'), t.origin, filled: false),
          Padding(
            padding: const EdgeInsets.only(left: 6),
            child: Row(
              children: [
                Container(width: 2, height: 40, color: _line),
                const SizedBox(width: 24),
                if (t.approxKm != null)
                  Text('≈ ${t.approxKm!.round()} km', style: const TextStyle(fontSize: 13, color: _muted)),
              ],
            ),
          ),
          _place(tr('To'), t.destination, filled: true),
          const SizedBox(height: 22),
          Container(
            padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
            decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(16)),
            child: Column(
              children: [
                for (var i = 0; i < facts.length; i++) ...[
                  if (i > 0) const Divider(height: 1, color: _line),
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 11),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Expanded(
                          child: Text(facts[i].$1, style: const TextStyle(fontSize: 13.5, color: _muted)),
                        ),
                        Text(
                          facts[i].$2,
                          textAlign: TextAlign.right,
                          style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: kNavy),
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _place(String label, String? place, {required bool filled}) => Row(
    children: [
      Container(
        width: 14,
        height: 14,
        decoration: BoxDecoration(
          color: filled ? kNavy : Colors.white,
          shape: BoxShape.circle,
          border: Border.all(color: kNavy, width: 2.5),
        ),
      ),
      const SizedBox(width: 14),
      SizedBox(
        width: notEnglish ? 54 : 44, // Tamil and Hindi words are wider
        child: Text(label, maxLines: 1, softWrap: false, style: const TextStyle(fontSize: 13, color: _muted)),
      ),
      Expanded(
        child: Text(
          (place ?? '—').toUpperCase(),
          style: TextStyle(
            fontSize: 20,
            fontWeight: FontWeight.w700,
            color: kNavy,
            letterSpacing: notEnglish ? 0 : 0.3,
          ),
        ),
      ),
    ],
  );
}
