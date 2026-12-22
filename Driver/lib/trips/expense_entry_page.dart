import 'package:flutter/material.dart';

import '../pill.dart';
import '../motion.dart';
import '../theme.dart';
import 'expense_payments_sheet.dart';
import 'expenses_service.dart';
import 'trip_service.dart';
import 'update_expenses_page.dart' show rupees;
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _soft = Color(0xFFF4F6F9);
const _go = Color(0xFF12805C);
const _red = Color(0xFFB42318);
const _warn = Color(0xFFB54708);

/// One payment for one expense: big digits, our own big number pad, then
/// "Add ₹X to Parking?" (and a second question above ₹5,000). Pops the
/// updated [TripExpenses] after adding. With [editing] it changes that
/// payment's amount instead (any time while the trip is Started).
class ExpenseEntryPage extends StatefulWidget {
  const ExpenseEntryPage({
    super.key,
    required this.trip,
    required this.kind,
    required this.service,
    required this.start,
    this.editing,
    this.onLoggedOut,
  });

  final DriverTrip trip;
  final ExpenseKind kind;
  final ExpensesService service;
  final TripExpenses start;
  final ExpensePayment? editing;
  final VoidCallback? onLoggedOut;

  @override
  State<ExpenseEntryPage> createState() => _ExpenseEntryPageState();
}

class _ExpenseEntryPageState extends State<ExpenseEntryPage> {
  late String _digits = widget.editing?.amount.toString() ?? '';
  bool _busy = false;
  String? _error;
  late TripExpenses _data = widget.start;

  int get _amount => int.tryParse(_digits) ?? 0;

  void _press(String key) {
    setState(() {
      _error = null;
      if (key == '⌫') {
        if (_digits.isNotEmpty) _digits = _digits.substring(0, _digits.length - 1);
      } else if (_digits.isEmpty && key == '0') {
        // no leading zero
      } else if (_digits.length < 6) {
        final next = _digits + key;
        if (int.parse(next) <= expenseMax) _digits = next;
      }
    });
  }

  Future<bool> _ask({
    required String title,
    String? body,
    required String yes,
    required String no,
    Color yesColor = _go,
  }) => askDriver(context, title: title, body: body, yes: yes, no: no, yesColor: yesColor);

  Future<void> _add() async {
    final amount = _amount;
    if (amount <= 0) return;
    final k = widget.kind;
    final old = widget.editing;
    if (old != null && amount == old.amount) return;
    final asked = old == null
        ? await _ask(
            title: tr('Add ₹{amount} to {kind}?', {'amount': rupees(amount), 'kind': tr(k.name)}),
            yes: tr('YES, ADD'),
            no: tr('NO'),
          )
        : await _ask(
            title: tr('Change ₹{old} to ₹{amount}?', {'old': rupees(old.amount), 'amount': rupees(amount)}),
            body: tr('This {kind} payment will be ₹{amount}.', {'kind': tr(k.name), 'amount': rupees(amount)}),
            yes: tr('YES, CHANGE'),
            no: tr('NO'),
          );
    if (!asked) return;
    if (amount > expenseBig &&
        !await _ask(
          title: tr('Big amount: ₹{amount}', {'amount': rupees(amount)}),
          body: tr('Check the number again. Is ₹{amount} correct?', {'amount': rupees(amount)}),
          yes: tr('YES, CORRECT'),
          no: tr('CHANGE'),
          yesColor: _warn,
        )) {
      return;
    }
    if (!mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    final navigator = Navigator.of(context);
    final overlay = Overlay.of(context, rootOverlay: true);
    try {
      final TripExpenses d;
      if (old == null) {
        d = await widget.service.add(widget.trip.tripId, k.key, amount);
        showPill(
          overlay,
          tr('₹{amount} added to {kind}. Total ₹{total}.', {
            'amount': rupees(amount),
            'kind': tr(k.name),
            'total': rupees(d.totals[k.key] ?? amount),
          }),
        );
      } else {
        d = await widget.service.change(widget.trip.tripId, old.id, amount);
        showPill(
          overlay,
          tr('{kind} changed to ₹{amount}. Total ₹{total}.', {
            'kind': tr(k.name),
            'amount': rupees(amount),
            'total': rupees(d.totals[k.key] ?? amount),
          }),
        );
      }
      navigator.pop(d);
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) {
        setState(() {
          _busy = false;
          _error = e.message;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = old == null
              ? tr("Couldn't add the payment. Please try again.")
              : tr("Couldn't change the payment. Please try again.");
        });
      }
    }
  }

  Future<void> _showPayments() async {
    final d = await showExpensePayments(
      context,
      trip: widget.trip,
      kind: widget.kind,
      service: widget.service,
      data: _data,
      onLoggedOut: widget.onLoggedOut,
    );
    if (d != null && mounted) setState(() => _data = d);
  }

  @override
  Widget build(BuildContext context) {
    final k = widget.kind;
    final total = _data.totals[k.key] ?? 0;
    final count = _data.counts[k.key] ?? 0;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        actions: [
          if (count > 0 && widget.editing == null)
            TextButton(
              key: const Key('see-payments'),
              onPressed: _showPayments,
              style: TextButton.styleFrom(foregroundColor: kNavy),
              child: Text(
                count == 1 ? tr('1 payment') : tr('{n} payments', {'n': count}),
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
            ),
        ],
      ),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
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
                          tr(k.name),
                          style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700, color: kNavy),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                widget.editing != null
                    ? tr('Changing ₹{amount} paid {when}', {
                        'amount': rupees(widget.editing!.amount),
                        'when': paidAt(widget.editing!.at),
                      })
                    : total > 0
                    ? tr('Added so far: ₹{amount}', {'amount': rupees(total)})
                    : tr('Nothing added yet'),
                style: const TextStyle(fontSize: 14, color: _muted),
              ),
              Expanded(
                child: Center(
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    // Each key press gives the amount a small bump, like a
                    // calculator (user, 2026-12-20).
                    child: TweenAnimationBuilder<double>(
                      key: ValueKey(_digits),
                      tween: Tween(begin: _digits.isEmpty ? 1 : 1.06, end: 1),
                      duration: const Duration(milliseconds: 220),
                      curve: Motion.curve,
                      builder: (_, s, child) => Transform.scale(scale: s, child: child),
                      child: AnimatedDefaultTextStyle(
                        duration: Motion.quick,
                        style: TextStyle(
                          fontSize: 64,
                          fontWeight: FontWeight.w800,
                          color: _digits.isEmpty ? const Color(0xFFC5CBD5) : kNavy,
                          letterSpacing: notEnglish ? 0 : 1,
                          fontFamily: kFontFamily,
                          fontFamilyFallback: const [
                            'NotoSansTamil',
                            'NotoSansDevanagari',
                            'NotoSansTelugu',
                            'NotoSansKannada',
                            'NotoSansMalayalam',
                          ],
                        ),
                        child: Text('₹ ${_digits.isEmpty ? '0' : rupees(_amount)}', key: const Key('entry-amount')),
                      ),
                    ),
                  ),
                ),
              ),
              SmoothSize(
                child: _error == null
                    ? const SizedBox(width: double.infinity)
                    : Reveal(
                        key: ValueKey(_error),
                        offset: 6,
                        child: Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: Text(
                            _error!,
                            key: const Key('entry-error'),
                            textAlign: TextAlign.center,
                            style: const TextStyle(fontSize: 14, color: _red),
                          ),
                        ),
                      ),
              ),
              _keypad(),
              const SizedBox(height: 14),
              Pressable(
                enabled: !_busy && _amount > 0,
                child: FilledButton(
                  key: const Key('entry-add'),
                  onPressed: _busy || _amount <= 0 || _amount == widget.editing?.amount ? null : _add,
                  style: FilledButton.styleFrom(
                    backgroundColor: _go,
                    foregroundColor: Colors.white,
                    disabledBackgroundColor: _go.withValues(alpha: 0.35),
                    disabledForegroundColor: Colors.white,
                    minimumSize: const Size.fromHeight(58),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
                  ),
                  child: Swap(
                    alignment: Alignment.center,
                    child: _busy
                        ? const SizedBox(
                            key: ValueKey('busy'),
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(strokeWidth: 2.4, color: Colors.white),
                          )
                        : Text(
                            _amount <= 0
                                ? tr('TYPE THE AMOUNT')
                                : widget.editing != null
                                ? tr('SAVE ₹{amount}', {'amount': rupees(_amount)})
                                : tr('ADD ₹{amount}', {'amount': rupees(_amount)}),
                            key: ValueKey(_amount <= 0),
                            style: TextStyle(
                              fontSize: 17,
                              fontWeight: FontWeight.w800,
                              letterSpacing: notEnglish ? 0 : 1,
                            ),
                          ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _keypad() {
    const rows = [
      ['1', '2', '3'],
      ['4', '5', '6'],
      ['7', '8', '9'],
      ['', '0', '⌫'],
    ];
    return Column(
      children: [
        // The rows rise in one after another as the page opens.
        for (final (r, row) in rows.indexed)
          Reveal(
            index: r,
            offset: 24,
            child: Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: Row(
                children: [
                  for (var i = 0; i < row.length; i++) ...[
                    if (i > 0) const SizedBox(width: 10),
                    Expanded(child: row[i].isEmpty ? const SizedBox(height: 62) : _key(row[i])),
                  ],
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _key(String label) => Pressable(scale: 0.9, enabled: !_busy, child: _keyBody(label));

  Widget _keyBody(String label) => Material(
    color: _soft,
    borderRadius: BorderRadius.circular(16),
    child: InkWell(
      key: Key('key-$label'),
      borderRadius: BorderRadius.circular(16),
      onTap: _busy ? null : () => _press(label),
      child: SizedBox(
        height: 62,
        child: Center(
          child: label == '⌫'
              ? const Icon(Icons.backspace_outlined, color: kNavy, size: 26)
              : Text(
                  label,
                  style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w700, color: kNavy),
                ),
        ),
      ),
    ),
  );
}
