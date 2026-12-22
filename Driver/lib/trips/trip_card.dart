import 'package:flutter/material.dart';

import '../motion.dart';
import '../theme.dart';
import 'expenses_service.dart';
import 'odometer_store.dart';
import 'start_trip_page.dart';
import 'trip_service.dart';
import 'update_expenses_page.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);

/// Green for the Mark as Started button (user's choice, 2026-12-15).
const _go = Color(0xFF12805C);

/// "TUTICORIN" -> "Tuticorin", "20 FT CONTAINER" -> "20 Ft Container".
/// Mixed-case text is left as typed.
String tidyText(String text) {
  if (text != text.toUpperCase()) return text;
  return text.toLowerCase().split(' ').map((w) => w.isEmpty ? w : w[0].toUpperCase() + w.substring(1)).join(' ');
}

/// "20 FT CONTAINER" -> "20 ft", "2 X 20 FEET CONTAINERS" -> "2 × 20 ft".
String shortSize(String size) {
  final s = size.toUpperCase();
  if (s.startsWith('2 X 20')) return '2 × 20 ft';
  if (s.startsWith('40')) return '40 ft';
  if (s.startsWith('20')) return '20 ft';
  if (s.startsWith('OPEN')) return tr('Open load');
  return tidyText(size);
}

String shortDate(DateTime d) => '${d.day} ${monthShort(d.month)}';

/// "2 Dec 2026".
String longDate(DateTime d) => '${d.day} ${monthShort(d.month)} ${d.year}';

/// Dot colour per status: not started (gold), on the road (navy), at the drop
/// point or done (green), cancelled (grey).
Color statusColor(String status) {
  switch (status) {
    case 'Assigned':
      return kGold;
    case 'Reached':
    case 'Unloaded':
    case 'Completed':
      return const Color(0xFF12805C);
    case 'Cancelled':
      return const Color(0xFF9AA3B2);
    default:
      return kNavy;
  }
}

/// The Trip Card on the Dashboard, under the Attendance Card: the driver's
/// trip now (one under way, else the next assigned one).
class TripCard extends StatefulWidget {
  const TripCard({
    super.key,
    required this.service,
    required this.odometer,
    required this.expenses,
    this.onLoggedOut,
    this.today,
    this.takePhoto,
  });

  final TripService service;

  /// Called when the server says the login has ended.
  final VoidCallback? onLoggedOut;

  /// For tests; normally today's date.
  final DateTime? today;

  /// Where the start odometer reading is kept (on the phone for now).
  final OdometerStore odometer;

  /// Update Expenses (saved to the server for the Trip Sheet).
  final ExpensesService expenses;

  /// For tests; normally the back camera.
  final Future<String?> Function()? takePhoto;

  @override
  State<TripCard> createState() => TripCardState();
}

class TripCardState extends State<TripCard> {
  CurrentTrip? _data;
  String? _error;
  bool _loading = true;
  bool _starting = false;

  DateTime get _today {
    final t = widget.today ?? DateTime.now();
    return DateTime(t.year, t.month, t.day);
  }

  /// Mark as Started: the Start Trip page asks for the odometer, then starts it.
  Future<void> _start(DriverTrip trip, {bool completing = false}) async {
    setState(() => _starting = true);
    await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => StartTripPage(
          trip: trip,
          service: widget.service,
          store: widget.odometer,
          takePhoto: widget.takePhoto ?? takeOdometerPhoto,
          completing: completing,
          onLoggedOut: widget.onLoggedOut,
        ),
      ),
    );
    if (!mounted) return;
    setState(() => _starting = false);
    await reload(); // show the real status, whatever happened
  }

  @override
  void initState() {
    super.initState();
    reload();
  }

  /// Fetch again (pull-to-refresh on the Dashboard calls this).
  Future<void> reload() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final data = await widget.service.currentTrip();
      if (mounted) setState(() => _data = data);
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't load your trip."));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final trip = _data?.trip;
    return Container(
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: _line),
        boxShadow: [
          BoxShadow(color: kNavy.withValues(alpha: 0.07), blurRadius: 24, offset: const Offset(0, 10)),
          BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
        ],
      ),
      padding: const EdgeInsets.fromLTRB(20, 18, 20, 32),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _header(trip),
          // Loading → the trip: a soft cross-fade while the card grows to fit.
          SmoothSize(
            child: Swap(
              child: KeyedSubtree(
                key: ValueKey(_loading && _data == null ? 'loading' : '${trip?.tripId}-${trip?.status}-$_error'),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: _body(trip)),
              ),
            ),
          ),
        ],
      ),
    );
  }

  List<Widget> _body(DriverTrip? trip) {
    return [
      if (_loading && _data == null)
        const SizedBox(
          height: 90,
          child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
        )
      else if (_error != null && _data == null)
        _message(_error!, retry: true)
      else if (trip == null)
        _message(tr('No trip assigned right now.'))
      else ...[
        const SizedBox(height: 22),
        _route(trip),
        const SizedBox(height: 26),
        _facts(trip),
        if (trip.status == 'Assigned') ...[const SizedBox(height: 18), _startButton(trip)],
        if (trip.status == 'Started') ...[const SizedBox(height: 18), _startedButtons(trip)],
        if ((_data?.moreOpen ?? 0) > 0) ...[
          const SizedBox(height: 14),
          Text(
            _data!.moreOpen == 1
                ? tr('1 more trip assigned after this')
                : tr('{n} more trips assigned', {'n': _data!.moreOpen}),
            style: const TextStyle(fontSize: 12.5, color: _muted),
          ),
        ],
      ],
    ];
  }

  Future<void> _updateExpenses(DriverTrip trip) async {
    await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => UpdateExpensesPage(trip: trip, service: widget.expenses, onLoggedOut: widget.onLoggedOut),
      ),
    );
    if (mounted) await reload(); // the new total on the card
  }

  /// A Started trip: Update Expenses and Mark as Trip Completed (end odometer
  /// and a Trip Sheet photo).
  Widget _startedButtons(DriverTrip trip) {
    final label = TextStyle(fontSize: 15, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.2);
    const shape = StadiumBorder(); // full pills (user, 2026-12-21)
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Pressable(
          child: OutlinedButton(
            key: const Key('update-expenses'),
            onPressed: () => _updateExpenses(trip),
            style: OutlinedButton.styleFrom(
              foregroundColor: kNavy,
              side: const BorderSide(color: kNavy, width: 1.4),
              minimumSize: const Size.fromHeight(52),
              shape: shape,
            ),
            child: Text(tr('UPDATE EXPENSES'), style: label),
          ),
        ),
        const SizedBox(height: 12),
        Pressable(
          child: FilledButton(
            key: const Key('complete-trip'),
            onPressed: _starting ? null : () => _start(trip, completing: true),
            style: FilledButton.styleFrom(
              backgroundColor: _go,
              foregroundColor: Colors.white,
              minimumSize: const Size.fromHeight(52),
              shape: shape,
            ),
            child: Text(tr('MARK AS TRIP COMPLETED'), style: label),
          ),
        ),
      ],
    );
  }

  /// Mark as Started: navy button; before the allowed day, a grey note instead.
  Widget _startButton(DriverTrip trip) {
    final from = trip.startFrom;
    if (from != null && _today.isBefore(from)) {
      return Container(
        key: const Key('start-later'),
        padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 15), // clear of the round ends
        decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(999)),
        child: Text(
          tr('You can start this trip from {date}', {'date': longDate(from)}),
          textAlign: TextAlign.center,
          style: const TextStyle(fontSize: 13.5, color: _muted, fontWeight: FontWeight.w500),
        ),
      );
    }
    return Pressable(
      child: FilledButton(
        key: const Key('start-trip'),
        onPressed: _starting ? null : () => _start(trip),
        style: FilledButton.styleFrom(
          backgroundColor: _go,
          foregroundColor: Colors.white,
          disabledBackgroundColor: _go.withValues(alpha: 0.6),
          minimumSize: const Size.fromHeight(52),
          shape: const StadiumBorder(),
        ),
        child: Swap(
          alignment: Alignment.center,
          child: _starting
              ? const SizedBox(
                  key: ValueKey('starting'),
                  width: 20,
                  height: 20,
                  child: CircularProgressIndicator(strokeWidth: 2.2, color: Colors.white),
                )
              : Text(
                  tr('MARK AS STARTED'),
                  key: const ValueKey('start'),
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.2),
                ),
        ),
      ),
    );
  }

  Widget _header(DriverTrip? trip) {
    return Row(
      children: [
        Container(
          width: 40,
          height: 40,
          decoration: BoxDecoration(color: kNavy.withValues(alpha: 0.08), borderRadius: BorderRadius.circular(12)),
          child: const Icon(Icons.local_shipping_outlined, color: kNavy, size: 22),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                tr('CURRENT TRIP'),
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w700,
                  letterSpacing: notEnglish ? 0 : 1.4,
                  color: kNavy,
                ),
              ),
              const SizedBox(height: 3),
              Row(
                children: [
                  AnimatedContainer(
                    duration: Motion.quick,
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(
                      color: trip == null ? const Color(0xFF9CA3AF) : statusColor(trip.status),
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Swap(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        trip == null ? (_loading ? tr('Loading…') : tr('Nothing to do')) : trStatus(trip.status),
                        key: ValueKey('${trip?.status}-$_loading'),
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: _muted),
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        if (trip != null)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
            decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(20)),
            child: Text(
              trip.tripId,
              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: kNavy),
            ),
          ),
      ],
    );
  }

  Widget _message(String text, {bool retry = false}) {
    return Padding(
      padding: const EdgeInsets.only(top: 18),
      child: Row(
        children: [
          Expanded(
            child: Text(text, style: const TextStyle(fontSize: 14, color: _muted)),
          ),
          if (retry)
            TextButton(
              onPressed: reload,
              style: TextButton.styleFrom(foregroundColor: kNavy),
              child: Text(tr('Try again'), style: TextStyle(fontWeight: FontWeight.w600)),
            ),
        ],
      ),
    );
  }

  /// From / To, with a line between the two dots.
  Widget _route(DriverTrip trip) {
    Widget stop(String label, String? place, {required bool filled}) => Row(
      children: [
        Container(
          width: 12,
          height: 12,
          decoration: BoxDecoration(
            color: filled ? kNavy : Colors.white,
            shape: BoxShape.circle,
            border: Border.all(color: kNavy, width: 2),
          ),
        ),
        const SizedBox(width: 14),
        SizedBox(
          width: notEnglish ? 50 : 40, // Tamil and Hindi words are wider
          child: Text(label, maxLines: 1, softWrap: false, style: const TextStyle(fontSize: 12, color: _muted)),
        ),
        Expanded(
          child: Text(
            place == null || place.isEmpty ? '—' : place.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: kNavy),
          ),
        ),
      ],
    );

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        stop(tr('From'), trip.origin, filled: false),
        Padding(
          padding: const EdgeInsets.only(left: 5),
          child: Row(
            children: [
              Container(width: 2, height: 46, color: _line),
              if (trip.approxKm != null) ...[
                const SizedBox(width: 59),
                Text('≈ ${trip.approxKm!.round()} km', style: const TextStyle(fontSize: 11.5, color: _muted)),
              ],
            ],
          ),
        ),
        stop(tr('To'), trip.destination, filled: true),
      ],
    );
  }

  /// Truck No and Scheduled Trip Date in a soft panel, side by side.
  Widget _facts(DriverTrip trip) {
    // Container and Customer are left out for now (the user may add them back).
    final facts = <(String, String)>[
      (tr('Truck No'), trip.truck ?? '—'),
      (tr('Scheduled Trip Date'), trip.scheduledDate == null ? '—' : longDate(trip.scheduledDate!)),
      // A started trip: what the driver has paid so far, set like the facts above (user, 2026-12-15).
      if (trip.status == 'Started')
        (tr('Expenses so far'), trip.expensesTotal > 0 ? '₹ ${rupees(trip.expensesTotal)}' : tr('None yet')),
    ];
    if (facts.isEmpty) return const SizedBox.shrink();

    Widget fact((String, String) f) => Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(f.$1, style: const TextStyle(fontSize: 11.5, color: _muted)),
        const SizedBox(height: 3),
        Text(
          f.$2,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ],
    );

    final rows = <Widget>[];
    for (var i = 0; i < facts.length; i += 2) {
      if (rows.isNotEmpty) rows.add(const SizedBox(height: 12));
      rows.add(
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(child: fact(facts[i])),
            const SizedBox(width: 12),
            Expanded(child: i + 1 < facts.length ? fact(facts[i + 1]) : const SizedBox.shrink()),
          ],
        ),
      );
    }
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(16)),
      child: Column(children: rows),
    );
  }
}
