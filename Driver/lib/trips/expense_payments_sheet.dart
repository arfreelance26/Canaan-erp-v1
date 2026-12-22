import 'package:flutter/material.dart';

import '../pill.dart';
import '../theme.dart';
import '../motion.dart';
import 'expense_entry_page.dart';
import 'expenses_service.dart';
import 'trip_service.dart';
import 'update_expenses_page.dart' show rupees;
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _go = Color(0xFF12805C);
const _red = Color(0xFFB42318);

/// A plain two-button question ("Add ₹200 to Parking?" YES, ADD / NO).
Future<bool> askDriver(
  BuildContext context, {
  required String title,
  String? body,
  required String yes,
  required String no,
  Color yesColor = _go,
}) async {
  final r = await showAppDialog<bool>(
    context: context,
    builder: (context) => AlertDialog(
      backgroundColor: Colors.white,
      surfaceTintColor: Colors.white,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
      title: Text(
        title,
        style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: kNavy),
      ),
      content: body == null ? null : Text(body, style: const TextStyle(fontSize: 15, color: _muted)),
      actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
      actions: [
        Row(
          children: [
            Expanded(
              child: OutlinedButton(
                key: const Key('ask-no'),
                onPressed: () => Navigator.of(context).pop(false),
                style: OutlinedButton.styleFrom(
                  foregroundColor: kNavy,
                  minimumSize: const Size.fromHeight(50),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                ),
                child: Text(no, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: FilledButton(
                key: const Key('ask-yes'),
                onPressed: () => Navigator.of(context).pop(true),
                style: FilledButton.styleFrom(
                  backgroundColor: yesColor,
                  minimumSize: const Size.fromHeight(50),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                ),
                child: Text(yes, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
              ),
            ),
          ],
        ),
      ],
    ),
  );
  return r == true;
}

/// "15 Dec, 2:10 PM"
String paidAt(DateTime d) {
  final h = d.hour % 12 == 0 ? 12 : d.hour % 12;
  return '${d.day} ${monthShort(d.month)}, $h:${d.minute.toString().padLeft(2, '0')} ${d.hour < 12 ? 'AM' : 'PM'}';
}

/// One expense's payments, each with CHANGE and REMOVE while the trip is
/// Started (user, 2026-12-15). Returns the latest data if anything changed.
Future<TripExpenses?> showExpensePayments(
  BuildContext context, {
  required DriverTrip trip,
  required ExpenseKind kind,
  required ExpensesService service,
  required TripExpenses data,
  VoidCallback? onLoggedOut,
}) async {
  var latest = data;
  var changed = false;
  final overlay = Overlay.of(context, rootOverlay: true);

  Future<void> change(BuildContext sheet, ExpensePayment p, void Function(void Function()) setSheet) async {
    final d = await Navigator.of(sheet).push<TripExpenses>(
      MaterialPageRoute(
        builder: (_) => ExpenseEntryPage(
          trip: trip,
          kind: kind,
          service: service,
          start: latest,
          editing: p,
          onLoggedOut: onLoggedOut,
        ),
      ),
    );
    if (d != null && sheet.mounted) {
      changed = true;
      setSheet(() => latest = d);
    }
  }

  Future<void> remove(BuildContext sheet, ExpensePayment p, void Function(void Function()) setSheet) async {
    if (!await askDriver(
      sheet,
      title: tr('Remove ₹{amount}?', {'amount': rupees(p.amount)}),
      body: tr('It will be taken off {kind}.', {'kind': tr(kind.name)}),
      yes: tr('REMOVE'),
      no: tr('KEEP'),
      yesColor: _red,
    )) {
      return;
    }
    try {
      final d = await service.remove(trip.tripId, p.id);
      changed = true;
      if (sheet.mounted) setSheet(() => latest = d);
      showPill(overlay, tr('₹{amount} removed from {kind}.', {'amount': rupees(p.amount), 'kind': tr(kind.name)}));
    } on TripProblem catch (e) {
      if (e.loggedOut) onLoggedOut?.call();
      showProblemPill(overlay, e.message);
    } catch (_) {
      showProblemPill(overlay, tr("Couldn't remove the payment."));
    }
  }

  await showModalBottomSheet<void>(
    context: context,
    sheetAnimationStyle: sheetMotion,
    backgroundColor: Colors.white,
    showDragHandle: true,
    isScrollControlled: true,
    shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(24))),
    builder: (sheet) => StatefulBuilder(
      builder: (sheet, setSheet) {
        final mine = latest.payments.where((p) => p.kind == kind.key).toList();
        return SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: MediaQuery.of(sheet).size.height * 0.75),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(
                    tr('{kind} payments', {'kind': tr(kind.name)}),
                    style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w700, color: kNavy),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    latest.canAdd
                        ? tr('Wrong amount? Change it or remove it.')
                        : tr('The trip is not under way. Call the office to correct a payment.'),
                    style: const TextStyle(fontSize: 13.5, color: _muted),
                  ),
                  const SizedBox(height: 12),
                  if (mine.isEmpty)
                    Padding(
                      padding: EdgeInsets.symmetric(vertical: 18),
                      child: Text(tr('No payments yet.'), style: TextStyle(color: _muted)),
                    ),
                  Flexible(
                    child: ListView.separated(
                      shrinkWrap: true,
                      itemCount: mine.length,
                      separatorBuilder: (_, _) => const SizedBox(height: 10),
                      itemBuilder: (_, i) => Reveal(
                        key: ValueKey('payment-${mine[i].id}'),
                        index: i,
                        offset: 12,
                        child: _paymentRow(
                          mine[i],
                          kind,
                          onChange: () => change(sheet, mine[i], setSheet),
                          onRemove: () => remove(sheet, mine[i], setSheet),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    ),
  );
  return changed ? latest : null;
}

Widget _paymentRow(ExpensePayment p, ExpenseKind k, {required VoidCallback onChange, required VoidCallback onRemove}) {
  return Container(
    padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
    decoration: BoxDecoration(
      color: Color.alphaBlend(k.color.withValues(alpha: 0.06), Colors.white),
      borderRadius: BorderRadius.circular(18),
    ),
    child: Row(
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '₹ ${rupees(p.amount)}',
                key: Key('payment-amount-${p.id}'),
                style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w800, color: kNavy),
              ),
              const SizedBox(height: 2),
              Text(
                p.edited ? '${paidAt(p.at)} · ${tr('changed')}' : paidAt(p.at),
                style: const TextStyle(fontSize: 13, color: _muted),
              ),
            ],
          ),
        ),
        if (p.canChange) ...[
          Pressable(
            scale: 0.94,
            child: OutlinedButton(
              key: Key('change-${p.id}'),
              onPressed: onChange,
              style: OutlinedButton.styleFrom(
                foregroundColor: kNavy,
                backgroundColor: Colors.white,
                side: BorderSide(color: kNavy.withValues(alpha: 0.25)),
                minimumSize: const Size(0, 44),
                padding: const EdgeInsets.symmetric(horizontal: 14),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              child: Text(
                tr('CHANGE'),
                style: TextStyle(fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 0.5),
              ),
            ),
          ),
          const SizedBox(width: 8),
          TextButton(
            key: Key('remove-${p.id}'),
            onPressed: onRemove,
            style: TextButton.styleFrom(
              foregroundColor: _red,
              minimumSize: const Size(0, 44),
              padding: const EdgeInsets.symmetric(horizontal: 10),
            ),
            child: Text(
              tr('REMOVE'),
              style: TextStyle(fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 0.5),
            ),
          ),
        ],
      ],
    ),
  );
}
