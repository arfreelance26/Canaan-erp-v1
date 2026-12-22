import 'package:flutter/material.dart';

import '../l10n.dart';
import '../motion.dart';
import '../theme.dart';
import '../trips/start_trip_page.dart' show takeOdometerPhoto;
import '../trips/trip_service.dart' show TripProblem;
import '../trips/update_expenses_page.dart' show rupees;
import 'fill_diesel_page.dart';
import 'fuel_service.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);
const _go = Color(0xFF12805C);

/// "₹19,471.25" / "₹19,500": Indian grouping, paise only when there are some.
String moneyText(double v) {
  final whole = v.truncate();
  final paise = ((v - whole) * 100).round();
  return '₹${rupees(whole)}${paise == 0 ? '' : '.${paise.toString().padLeft(2, '0')}'}';
}

/// "19 Dec, 7:04 PM" on the phone's clock.
String fillTime(DateTime t) {
  final h = t.hour % 12 == 0 ? 12 : t.hour % 12;
  final m = t.minute.toString().padLeft(2, '0');
  return '${t.day} ${monthShort(t.month)}, $h:$m ${t.hour < 12 ? 'AM' : 'PM'}';
}

/// The Fuel tab (user, 2026-12-19): the fills this driver sent and what the
/// office did with them, and a big FILL DIESEL button fixed at the bottom,
/// under the thumb (user asked to move it down from the top).
class FuelTab extends StatefulWidget {
  const FuelTab({
    super.key,
    required this.service,
    this.fluid = Fluid.diesel,
    this.takePhoto = takeOdometerPhoto,
    this.early,
    this.onLoggedOut,
  });

  final FuelService service;

  /// The AdBlue tab is this same screen for AdBlue (user, 2026-12-20).
  final Fluid fluid;
  final Future<String?> Function() takePhoto;
  final VoidCallback? onLoggedOut;

  /// The fills already on their way (asked for at start-up); used once, for
  /// the first list, instead of asking again.
  final Future<List<FuelFill>>? early;

  @override
  State<FuelTab> createState() => _FuelTabState();
}

class _FuelTabState extends State<FuelTab> with SingleTickerProviderStateMixin {
  bool get _blue => widget.fluid == Fluid.adblue;
  List<FuelFill>? _fills;
  String? _error;

  bool _usedEarly = false;

  /// FILL DIESEL / FILL ADBLUE: on a tap the gold circle slides to the far end
  /// before the Fill page opens, and slides home when the driver is back
  /// (user, 2026-12-20).
  late final AnimationController _slide = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 300),
    reverseDuration: const Duration(milliseconds: 380),
  );

  @override
  void dispose() {
    _slide.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final early = _usedEarly ? null : widget.early;
    if (early != null) _usedEarly = true;
    try {
      final fills = await (early ?? widget.service.fills());
      if (mounted) {
        setState(() {
          _fills = fills;
          _error = null;
        });
      }
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _error = _blue ? tr("Couldn't load your AdBlue fills") : tr("Couldn't load your diesel fills"));
      }
    }
  }

  Future<void> _fill() async {
    if (_slide.isAnimating || _slide.value > 0) return; // one tap at a time
    await _slide.forward();
    if (!mounted) return;
    final sent = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => FillDieselPage(
          service: widget.service,
          fluid: widget.fluid,
          takePhoto: widget.takePhoto,
          onLoggedOut: widget.onLoggedOut,
        ),
      ),
    );
    if (mounted) _slide.reverse();
    if (sent == true) await _load();
  }

  @override
  Widget build(BuildContext context) {
    final fills = _fills;
    return Column(
      children: [
        Expanded(
          child: RefreshIndicator(color: kNavy, onRefresh: _load, child: _list(fills)),
        ),
        Padding(
          // Above the glass bar.
          padding: EdgeInsets.fromLTRB(16, 8, 16, 12 + MediaQuery.paddingOf(context).bottom),
          child: Reveal(index: 2, offset: 30, child: _fillButton()),
        ),
      ],
    );
  }

  Widget _list(List<FuelFill>? fills) => ListView(
    physics: const AlwaysScrollableScrollPhysics(),
    padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
    children: [
      Text(
        _blue ? tr('MY ADBLUE FILLS') : tr('MY DIESEL FILLS'),
        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.3, color: _muted),
      ),
      const SizedBox(height: 10),
      if (fills == null && _error == null)
        const Padding(
          padding: EdgeInsets.only(top: 40),
          child: Center(child: CircularProgressIndicator(color: kNavy)),
        )
      else if (fills == null)
        Padding(
          padding: const EdgeInsets.only(top: 30),
          child: Text(
            _error!,
            key: const Key('fuel-load-error'),
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 14.5, color: _muted),
          ),
        )
      else if (fills.isEmpty)
        Padding(
          padding: const EdgeInsets.only(top: 30),
          child: Text(
            _blue ? tr('No AdBlue fills sent yet.') : tr('No diesel fills sent yet.'),
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 14.5, color: _muted),
          ),
        )
      else
        // Each fill comes in a moment after the one above; a fill just sent
        // drops in on top (its own key, so only it animates).
        for (final (i, f) in fills.indexed) ...[
          Reveal(key: ValueKey('reveal-${f.id}'), index: i, child: _fillRow(f)),
          const SizedBox(height: 10),
        ],
    ],
  );

  /// Blue pill (user, 2026-12-19): the app's navy gradient, like Mark Present,
  /// with the pump in a gold circle.
  Widget _fillButton() => Pressable(child: _fillButtonBody());

  /// The gold circle; [t] runs 0 → 1 as it slides to the far end.
  Widget _fillCircle(double t) => Container(
    width: 58,
    height: 58,
    decoration: BoxDecoration(
      color: kGold,
      shape: BoxShape.circle,
      boxShadow: [
        BoxShadow(
          color: Colors.black.withValues(alpha: 0.18 * t),
          blurRadius: 10,
          offset: const Offset(0, 3),
        ),
      ],
    ),
    child: Icon(_blue ? Icons.water_drop_rounded : Icons.local_gas_station_rounded, color: Colors.white, size: 30),
  );

  Widget _fillButtonBody() => DecoratedBox(
    decoration: BoxDecoration(
      borderRadius: BorderRadius.circular(100),
      gradient: const LinearGradient(
        colors: [Color(0xFF2A4470), kNavy],
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
      ),
      boxShadow: [BoxShadow(color: kNavy.withValues(alpha: 0.28), blurRadius: 16, offset: const Offset(0, 6))],
    ),
    child: Material(
      color: Colors.transparent,
      shape: const StadiumBorder(),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        key: Key(_blue ? 'fill-adblue' : 'fill-diesel'),
        onTap: _fill,
        // No grey ripple: the sliding circle is the feedback.
        splashFactory: NoSplash.splashFactory,
        highlightColor: Colors.transparent,
        child: Padding(
          padding: const EdgeInsets.all(10),
          child: AnimatedBuilder(
            animation: _slide,
            builder: (context, row) {
              final t = Curves.easeInOutCubic.transform(_slide.value);
              return LayoutBuilder(
                builder: (context, box) => Stack(
                  alignment: Alignment.centerLeft,
                  children: [
                    // The words and arrow fade out as the circle passes over them.
                    Opacity(opacity: (1 - t * 1.6).clamp(0.0, 1.0), child: row),
                    Transform.translate(
                      offset: Offset(t * (box.maxWidth - 58), 0),
                      child: Transform.rotate(angle: t * 0.35, child: _fillCircle(t)),
                    ),
                  ],
                ),
              );
            },
            child: Row(
              children: [
                const SizedBox(width: 58, height: 58),
                const SizedBox(width: 16),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        _blue ? tr('FILL ADBLUE') : tr('FILL DIESEL'),
                        style: TextStyle(
                          fontSize: 21,
                          fontWeight: FontWeight.w800,
                          color: Colors.white,
                          letterSpacing: notEnglish ? 0 : 1.2,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        tr('Odometer, pump and bill photos'),
                        style: TextStyle(fontSize: 13, color: Colors.white.withValues(alpha: 0.8)),
                      ),
                    ],
                  ),
                ),
                const Icon(Icons.arrow_forward_rounded, color: Colors.white, size: 26),
                const SizedBox(width: 12),
              ],
            ),
          ),
        ),
      ),
    ),
  );

  Widget _fillRow(FuelFill f) {
    final (label, color, bg) = switch (f.status) {
      'Added' => (_blue ? tr('In AdBlue History') : tr('In Fuel History'), _go, const Color(0xFFE7F4EE)),
      'Not used' => (tr('Not used'), _muted, _soft),
      _ => (tr('Sent to office'), const Color(0xFF9A6B00), const Color(0xFFFBF3DF)),
    };
    return Container(
      key: Key('fill-${f.id}'),
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: _line),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  f.truckNumber,
                  style: const TextStyle(fontSize: 16.5, fontWeight: FontWeight.w700, color: kNavy),
                ),
              ),
              // Sent → In History glides from one colour and word to the next.
              AnimatedContainer(
                duration: Motion.medium,
                curve: Motion.curve,
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(20)),
                child: Swap(
                  alignment: Alignment.centerRight,
                  child: Text(
                    label,
                    key: ValueKey(label),
                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: color),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            [fillTime(f.sentAt), if (f.trip != null) f.trip!].join('  ·  '),
            style: const TextStyle(fontSize: 13, color: _muted),
          ),
          // The office corrected the numbers after checking the photos (user, 2026-12-20).
          if (f.edited) ...[
            const SizedBox(height: 6),
            Container(
              key: Key('fill-edited-${f.id}'),
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
              decoration: BoxDecoration(color: const Color(0xFFEEF2F8), borderRadius: BorderRadius.circular(20)),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.edit_outlined, size: 14, color: kNavy),
                  const SizedBox(width: 4),
                  Text(
                    tr('Edited by office'),
                    style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: kNavy),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 10),
          // The odometer is the longest number, so it gets the widest column;
          // all columns line up at the top (user, 2026-12-20: "km" fell to a new line).
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _fact(tr('Odometer'), '${rupees(f.odometer)} km', flex: 13),
              const SizedBox(width: 8),
              _fact(tr('Litres'), '${litresText(f.litres)} L', flex: 7),
              if (f.amount != null) ...[
                const SizedBox(width: 8),
                _fact(tr('Amount paid'), moneyText(f.amount!), flex: 10),
              ],
              if (f.mileage != null) ...[
                const SizedBox(width: 8),
                _fact(tr('Mileage'), '${f.mileage!.toStringAsFixed(2)} km/L', flex: 10),
              ],
            ],
          ),
        ],
      ),
    );
  }

  /// One label + value. The value always stays on one line: on a narrow
  /// phone it shrinks a little instead of breaking ("10,44,800 / km").
  Widget _fact(String label, String value, {int flex = 1}) => Expanded(
    flex: flex,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: const TextStyle(fontSize: 12, color: _muted)),
        const SizedBox(height: 2),
        FittedBox(
          fit: BoxFit.scaleDown,
          alignment: Alignment.centerLeft,
          child: Text(
            value,
            maxLines: 1,
            softWrap: false,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: kNavy),
          ),
        ),
      ],
    ),
  );
}
