import 'dart:io';

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../pill.dart';
import '../theme.dart';
import '../motion.dart';
import '../number_pad.dart';
import 'odometer_store.dart';
import 'update_expenses_page.dart' show rupees;
import 'trip_service.dart';
import '../l10n.dart';

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);
const _go = Color(0xFF12805C);
const _red = Color(0xFFB42318);

/// Opens the back camera (it faces the dashboard) and returns the photo's path,
/// or null if the driver backed out.
Future<String?> takeOdometerPhoto() async {
  final shot = await ImagePicker().pickImage(
    source: ImageSource.camera,
    preferredCameraDevice: CameraDevice.rear,
    maxWidth: 1600, // the numbers must stay readable
    imageQuality: 80,
  );
  return shot?.path;
}

/// The typed km, or null if empty. Throws [FormatException] with a message for
/// the driver when it isn't a sensible reading.
int? parseOdometer(String text) {
  final t = text.trim();
  if (t.isEmpty) return null;
  final km = int.tryParse(t);
  if (km == null) throw FormatException(tr('Type whole km only, numbers only.'));
  if (km <= 0) throw FormatException(tr('The reading must be more than 0.'));
  if (km > 9999999) throw FormatException(tr('That reading is too long. Check the number.'));
  return km;
}

/// Start Trip's "Received Advance" in whole ₹ (0 = nothing), or null when
/// empty. Throws [FormatException] with a message for the driver.
int? parseAdvance(String text) {
  final t = text.trim();
  if (t.isEmpty) return null;
  final rupees = int.tryParse(t);
  if (rupees == null || rupees < 0 || rupees > 999999) {
    throw FormatException(tr('The received advance must be whole rupees.'));
  }
  return rupees;
}

/// "low" (below the last reading), "short" / "high" (a lot less / more than
/// expected, or too high when starting), else null.
String? odometerCheck(DriverTrip t, int? km) {
  if (km == null) return null;
  if (t.kmLow != null && km < t.kmLow!) return 'low';
  if (t.kmShort != null && km < t.kmShort!) return 'short';
  if (t.kmHigh != null && km > t.kmHigh!) return 'high';
  return null;
}

/// Start Trip: the driver gives the odometer (a photo, a typed reading, or
/// both), then starts the trip. With [completing] it is Complete Trip instead:
/// the end odometer the same way plus a photo of the Trip Sheet (required,
/// user 2026-12-15). Pops true when the trip was started / completed.
class StartTripPage extends StatefulWidget {
  const StartTripPage({
    super.key,
    required this.trip,
    required this.service,
    required this.store,
    this.takePhoto = takeOdometerPhoto,
    this.completing = false,
    this.onLoggedOut,
  });

  final DriverTrip trip;
  final TripService service;
  final OdometerStore store;
  final Future<String?> Function() takePhoto;
  final bool completing;
  final VoidCallback? onLoggedOut;

  @override
  State<StartTripPage> createState() => _StartTripPageState();
}

class _StartTripPageState extends State<StartTripPage> {
  final _km = TextEditingController();
  final _advance = TextEditingController(); // Start Trip only (user, 2026-12-20)
  String? _photo;
  String? _sheet; // the Trip Sheet photo (completing only)
  String? _error;
  bool _starting = false;

  // Our own keypad (user, 2026-12-20), as on Fill Diesel: the box being typed
  // into; NEXT goes from Received Advance to the km, DONE closes it.
  TextEditingController? _active;
  final _boxKeys = <TextEditingController, GlobalKey>{};
  List<TextEditingController> get _order => [_advance, _km];

  /// Opens the keypad on a box and scrolls it into view above the keypad.
  void _open(TextEditingController c) {
    setState(() {
      _active = c;
      _error = null;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final ctx = _boxKeys[c]?.currentContext;
      if (ctx != null && ctx.mounted) {
        Scrollable.ensureVisible(ctx, alignment: 0.3, duration: const Duration(milliseconds: 200));
      }
    });
  }

  /// A keypad key: a digit, "⌫" or "next". Both boxes take whole numbers.
  void _press(String key) {
    final c = _active;
    if (c == null) return;
    if (key == 'next') {
      final i = _order.indexOf(c);
      if (i < _order.length - 1) {
        _open(_order[i + 1]);
      } else {
        setState(() => _active = null);
      }
      return;
    }
    final next = typeOnPad(c.text, key, decimals: false, maxLength: c == _advance ? 6 : 7);
    if (next == null) return;
    c.text = next;
    setState(() => _error = null); // also redraws the lines under the boxes
  }

  /// A number box that opens our keypad.
  Widget _numberBox(
    TextEditingController c, {
    required Key key,
    required String hint,
    String? prefix,
    String suffix = '',
  }) => KeyedSubtree(
    key: _boxKeys.putIfAbsent(c, GlobalKey.new),
    child: NumberBox(
      tapKey: key,
      text: c.text,
      hint: hint,
      prefix: prefix,
      suffix: suffix,
      active: _active == c,
      onTap: _starting ? null : () => _open(c),
    ),
  );

  @override
  void dispose() {
    _km.dispose();
    _advance.dispose();
    super.dispose();
  }

  Future<void> _takePhoto({bool sheet = false}) async {
    setState(() => _error = null);
    try {
      final path = await widget.takePhoto();
      if (path != null && mounted) setState(() => sheet ? _sheet = path : _photo = path);
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = sheet
              ? tr("Couldn't open the camera. Allow camera access to photograph the Trip Sheet.")
              : tr("Couldn't open the camera. Allow camera access, or type the reading below."),
        );
      }
    }
  }

  void _viewPhoto(String? path, String title) {
    if (path == null) return;
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          backgroundColor: Colors.black,
          appBar: AppBar(
            backgroundColor: Colors.black,
            foregroundColor: Colors.white,
            title: Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w600)),
          ),
          body: InteractiveViewer(
            maxScale: 6,
            child: Center(
              child: Hero(
                tag: path,
                child: Image.file(File(path), fit: BoxFit.contain),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Future<void> _start() async {
    FocusScope.of(context).unfocus();
    setState(() => _active = null);
    // Start Trip asks for the advance; Complete Trip asks again to confirm it.
    final int? advance;
    try {
      advance = parseAdvance(_advance.text);
    } on FormatException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    if (advance == null) {
      setState(() => _error = tr('Type the advance you received. Type 0 if you got nothing.'));
      return;
    }
    final int? km;
    try {
      km = parseOdometer(_km.text);
    } on FormatException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    if (km == null && _photo == null) {
      setState(() => _error = tr('Take a photo of the odometer, or type the reading.'));
      return;
    }
    if (widget.completing && _sheet == null) {
      setState(() => _error = tr('Take a photo of the Trip Sheet.'));
      return;
    }
    final check = odometerCheck(widget.trip, km);
    if (check == 'low' && widget.completing) {
      setState(() => _error = tr("The end reading can't be less than the start reading. Look at the meter again."));
      return;
    }
    if (check != null && !await _isCorrect(km!, check)) return;
    if (!mounted) return;
    setState(() {
      _error = null;
      _starting = true;
    });
    final navigator = Navigator.of(context);
    final overlay = Overlay.of(context, rootOverlay: true);
    try {
      if (widget.completing) {
        await widget.service.completeTrip(
          widget.trip.tripId,
          km: km,
          photoPath: _photo,
          sheetPath: _sheet!,
          receivedAdvance: advance,
        );
      } else {
        await widget.service.startTrip(widget.trip.tripId, km: km, photoPath: _photo, receivedAdvance: advance);
      }
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) {
        setState(() {
          _starting = false;
          _error = e.message;
        });
      }
      return;
    } catch (_) {
      if (mounted) {
        setState(() {
          _starting = false;
          _error = widget.completing
              ? tr("Couldn't complete the trip. Please try again.")
              : tr("Couldn't start the trip. Please try again.");
        });
      }
      return;
    }
    // Done in the ERP. Keep the reading on the phone; a problem here never undoes it.
    var kept = true;
    try {
      await widget.store.save(
        tripId: widget.trip.tripId,
        kind: widget.completing ? 'end' : 'start',
        km: km,
        photoPath: _photo,
      );
    } catch (_) {
      kept = false;
    }
    if (kept) {
      showPill(
        overlay,
        widget.completing
            ? tr('{trip} completed. Thank you!', {'trip': widget.trip.tripId})
            : tr('{trip} started. Safe journey!', {'trip': widget.trip.tripId}),
      );
    } else {
      showPill(
        overlay,
        widget.completing
            ? tr("{trip} completed, but the odometer couldn't be saved on this phone.", {'trip': widget.trip.tripId})
            : tr("{trip} started, but the odometer couldn't be saved on this phone.", {'trip': widget.trip.tripId}),
        icon: Icons.info_rounded,
        iconColor: kGold,
      );
    }
    navigator.pop(true);
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: _active == null,
    onPopInvokedWithResult: (didPop, _) {
      if (!didPop) setState(() => _active = null); // Back closes the keypad first
    },
    child: _page(),
  );

  Widget _page() {
    final t = widget.trip;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          widget.completing ? tr('Complete Trip') : tr('Start Trip'),
          style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ),
      body: SafeArea(
        child: Column(
          children: [
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
                children: [
                  Reveal(child: _tripBox(t)),
                  const SizedBox(height: 22),
                  // Complete Trip: the driver confirms the advance once more (user, 2026-12-20).
                  _label(widget.completing ? tr('CONFIRM RECEIVED ADVANCE (₹)') : tr('RECEIVED ADVANCE (₹)')),
                  const SizedBox(height: 10),
                  _advanceBox(),
                  const SizedBox(height: 8),
                  SmoothSize(child: _advanceHint()),
                  const SizedBox(height: 22),
                  _label(widget.completing ? tr('ODOMETER PHOTO AT THE END') : tr('ODOMETER PHOTO')),
                  const SizedBox(height: 10),
                  _photoBox(),
                  const SizedBox(height: 22),
                  _label(tr('ODOMETER READING (KM)')),
                  const SizedBox(height: 10),
                  _numberBox(_km, key: const Key('odometer-km'), hint: 'e.g. 125430', suffix: 'km'),
                  const SizedBox(height: 8),
                  SmoothSize(child: _kmHint()),
                  if (widget.completing) ...[
                    const SizedBox(height: 26),
                    _label(tr('TRIP SHEET PHOTO')),
                    const SizedBox(height: 10),
                    _photoBox(sheet: true),
                  ],
                ],
              ),
            ),
            SmoothSize(
              child: _error == null
                  ? const SizedBox(width: double.infinity)
                  : Reveal(
                      key: ValueKey(_error),
                      offset: 6,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
                        child: Text(
                          _error!,
                          key: const Key('start-error'),
                          textAlign: TextAlign.center,
                          style: const TextStyle(fontSize: 13.5, color: _red),
                        ),
                      ),
                    ),
            ),
            PadOrButton(
              pad: _active == null
                  ? null
                  : NumberPad(decimals: false, last: _order.indexOf(_active!) == _order.length - 1, onKey: _press),
              button: Padding(
                key: const ValueKey('go'),
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
                child: Pressable(
                  enabled: !_starting,
                  child: FilledButton(
                    key: const Key('start-confirm'),
                    onPressed: _starting ? null : _start,
                    style: FilledButton.styleFrom(
                      backgroundColor: _go,
                      foregroundColor: Colors.white,
                      disabledBackgroundColor: _go.withValues(alpha: 0.6),
                      minimumSize: const Size.fromHeight(54),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                    ),
                    child: Swap(
                      alignment: Alignment.center,
                      child: _starting
                          ? const SizedBox(
                              key: ValueKey('busy'),
                              width: 20,
                              height: 20,
                              child: CircularProgressIndicator(strokeWidth: 2.2, color: Colors.white),
                            )
                          : Text(
                              widget.completing ? tr('COMPLETE TRIP') : tr('START TRIP'),
                              key: const ValueKey('go'),
                              style: TextStyle(
                                fontSize: 15,
                                fontWeight: FontWeight.w700,
                                letterSpacing: notEnglish ? 0 : 1.2,
                              ),
                            ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// The cash advance the driver got for this trip, in whole rupees.
  Widget _advanceBox() => _numberBox(_advance, key: const Key('received-advance'), hint: 'e.g. 1500', prefix: '₹ ');

  /// Under the advance box: the office's Driver Advance to check the cash
  /// against, and a gold note when the typed amount is different. Never blocks:
  /// the office sees a different amount flagged (user, 2026-12-20).
  Widget _advanceHint() => widget.completing ? _confirmHint() : _officeHint();

  /// Complete Trip: what he typed at the start, to confirm against; a neutral
  /// note when it's different now (more may have been given on the way).
  Widget _confirmHint() {
    final start = widget.trip.startAdvance;
    int? typed;
    try {
      typed = parseAdvance(_advance.text);
    } on FormatException {
      typed = null;
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (start == null)
          Text(
            tr('The total advance you got for this trip. Type 0 if you got nothing.'),
            key: const Key('advance-hint'),
            style: const TextStyle(fontSize: 12.5, color: _muted),
          )
        else
          Text.rich(
            key: const Key('start-advance'),
            TextSpan(
              text: tr('At the start you said: '),
              children: [
                TextSpan(
                  text: '₹${rupees(start)}',
                  style: const TextStyle(fontWeight: FontWeight.w700, color: kNavy),
                ),
              ],
            ),
            style: const TextStyle(fontSize: 13.5, color: kNavy),
          ),
        if (start != null && typed != null && typed != start) ...[
          const SizedBox(height: 4),
          Text(
            tr("Not the same as at the start. No worries, we'll let the office know."),
            key: const Key('advance-differs'),
            style: const TextStyle(fontSize: 12.5, color: Color(0xFF9A6B00), fontWeight: FontWeight.w600),
          ),
        ],
      ],
    );
  }

  /// Start Trip: the office's Driver Advance, and a neutral note when the
  /// typed amount is different.
  Widget _officeHint() {
    final office = widget.trip.officeAdvance;
    int? typed;
    try {
      typed = parseAdvance(_advance.text);
    } on FormatException {
      typed = null;
    }
    final officeLine = office == null
        ? Text(
            tr('Type 0 if you got nothing.'),
            key: const Key('advance-hint'),
            style: const TextStyle(fontSize: 12.5, color: _muted),
          )
        : Text.rich(
            key: const Key('office-advance'),
            TextSpan(
              text: tr('Your advance from the office: '),
              children: [
                TextSpan(
                  text: '₹${rupees(office)}',
                  style: const TextStyle(fontWeight: FontWeight.w700, color: kNavy),
                ),
              ],
            ),
            style: const TextStyle(fontSize: 13.5, color: kNavy),
          );
    final differs = office != null && typed != null && typed != office;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        officeLine,
        if (differs) ...[
          const SizedBox(height: 4),
          Text(
            tr("Not the same as the office's amount. No worries, we'll let the office know."),
            key: const Key('advance-differs'),
            style: const TextStyle(fontSize: 12.5, color: Color(0xFF9A6B00), fontWeight: FontWeight.w600),
          ),
        ],
      ],
    );
  }

  /// Under the km box: what to do, or (as soon as it's typed) a red line when
  /// the reading looks wrong. No numbers: the driver reads the meter again.
  Widget _kmHint() {
    int? km;
    try {
      km = parseOdometer(_km.text);
    } on FormatException {
      km = null;
    }
    final check = odometerCheck(widget.trip, km);
    final t = widget.trip;
    final low = widget.completing
        ? tr('This is less than the start reading.')
        : t.lastKm != null
        ? (t.lastTrip == null
              ? tr("This is less than the truck's last reading ({km} km).", {'km': rupees(t.lastKm!)})
              : tr("This is less than the last trip's End km ({km} km).", {'km': rupees(t.lastKm!)}))
        : tr("This is less than the truck's last reading.");
    final text = switch (check) {
      'low' => '$low ${tr('Look at the meter again.')}',
      'short' => tr('This trip ran a lot less than expected. Check the meter.'),
      'high' when widget.completing => tr('This trip ran a lot more than expected. Check the meter.'),
      'high' => tr('This looks too high. Check for an extra digit.'),
      _ => tr('Take a photo, type the km shown on the meter, or both.'),
    };
    final hint = Text(
      text,
      key: const Key('odometer-hint'),
      style: TextStyle(
        fontSize: 12.5,
        color: check == null ? _muted : _red,
        fontWeight: check == null ? FontWeight.w400 : FontWeight.w600,
      ),
    );
    // The reading to read the meter against: Start Trip, the truck's last
    // reading (user, 2026-12-15); Complete Trip, this trip's start (2026-12-20).
    // Hidden while the reading is below it: the driver reads the meter again.
    final refKm = widget.completing ? t.startKm : t.lastKm;
    final expected = widget.completing ? t.expectedKm : null;
    if ((refKm == null && expected == null) || check == 'low') return hint;
    const bold = TextStyle(fontWeight: FontWeight.w700, color: kNavy);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (refKm != null)
          Text.rich(
            key: Key(widget.completing ? 'start-km' : 'last-km'),
            TextSpan(
              text: widget.completing
                  ? tr('Trip started at ')
                  : t.lastTrip == null
                  ? tr("Truck's last reading: ")
                  : tr('Last trip {trip} ended at ', {'trip': t.lastTrip}),
              children: [
                TextSpan(text: '${rupees(refKm)} km', style: bold),
                const TextSpan(text: '.'),
              ],
            ),
            style: const TextStyle(fontSize: 13.5, color: kNavy),
          ),
        // Complete Trip: the Expected KM and where the meter should end near
        // (user's choice, 2026-12-20: option 2, both numbers).
        if (expected != null) ...[
          if (refKm != null) const SizedBox(height: 2),
          // Wording: the user's (2026-12-20).
          Text.rich(
            key: const Key('expected-km'),
            TextSpan(
              text: tr('Total KM of the Journey: '),
              children: [TextSpan(text: '${rupees(expected)} km', style: bold)],
            ),
            style: const TextStyle(fontSize: 13.5, color: kNavy),
          ),
          if (refKm != null) ...[
            const SizedBox(height: 2),
            Text.rich(
              key: const Key('expected-end'),
              TextSpan(
                text: tr('Expected End Odometer: '),
                children: [TextSpan(text: '${rupees(refKm + expected)} km', style: bold)],
              ),
              style: const TextStyle(fontSize: 13.5, color: kNavy),
            ),
          ],
        ],
        const SizedBox(height: 4),
        hint,
      ],
    );
  }

  /// The reading looks wrong: "Is 1 km correct?" CHANGE / YES, CORRECT.
  Future<bool> _isCorrect(int km, String check) async {
    final r = await showAppDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: Text(
          tr('Is {km} km correct?', {'km': rupees(km)}),
          style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: kNavy),
        ),
        content: Text(switch (check) {
          'low' when widget.completing => tr('It is less than the start reading. Look at the meter again.'),
          'low' when widget.trip.lastKm != null =>
            widget.trip.lastTrip == null
                ? tr("It is less than the truck's last reading ({km} km). Look at the meter again.", {
                    'km': rupees(widget.trip.lastKm!),
                  })
                : tr("It is less than the last trip's End km ({km} km). Look at the meter again.", {
                    'km': rupees(widget.trip.lastKm!),
                  }),
          'low' => tr("It is less than the truck's last reading. Look at the meter again."),
          'short' => tr('This trip ran a lot less than expected. Check the meter.'),
          'high' when widget.completing => tr('This trip ran a lot more than expected. Check the meter.'),
          _ => tr('It looks too high. Check for an extra digit.'),
        }, style: const TextStyle(fontSize: 15, color: _muted)),
        actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        actions: [
          Row(
            children: [
              Expanded(
                child: OutlinedButton(
                  key: const Key('km-change'),
                  onPressed: () => Navigator.of(context).pop(false),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: kNavy,
                    minimumSize: const Size.fromHeight(50),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                  child: Text(tr('CHANGE'), style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton(
                  key: const Key('km-correct'),
                  onPressed: () => Navigator.of(context).pop(true),
                  style: FilledButton.styleFrom(
                    backgroundColor: const Color(0xFFB54708),
                    minimumSize: const Size.fromHeight(50),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                  child: Text(tr('YES, CORRECT'), style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
                ),
              ),
            ],
          ),
        ],
      ),
    );
    return r == true;
  }

  Widget _label(String text) => Text(
    text,
    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.3, color: _muted),
  );

  Widget _tripBox(DriverTrip t) => Container(
    padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
    decoration: BoxDecoration(color: _soft, borderRadius: BorderRadius.circular(16)),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '${(t.origin ?? '—').toUpperCase()} → ${(t.destination ?? '—').toUpperCase()}',
          style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: kNavy),
        ),
        const SizedBox(height: 4),
        Text(
          [t.tripId, if (t.truck != null) t.truck!].join('  ·  '),
          style: const TextStyle(fontSize: 13, color: _muted),
        ),
      ],
    ),
  );

  /// The empty box and the photo cross-fade while the box resizes.
  Widget _photoBox({bool sheet = false}) => SmoothSize(
    child: Swap(
      child: KeyedSubtree(
        key: ValueKey(sheet ? _sheet : _photo),
        // Full width always: the cross-fade alone would let the box shrink to its words.
        child: SizedBox(
          width: double.infinity,
          child: _photoBoxBody(sheet: sheet),
        ),
      ),
    ),
  );

  Widget _photoBoxBody({bool sheet = false}) {
    final path = sheet ? _sheet : _photo;
    final name = sheet ? 'sheet' : 'odometer';
    if (path == null) {
      return Pressable(
        enabled: !_starting,
        child: InkWell(
          key: Key('$name-photo'),
          borderRadius: BorderRadius.circular(16),
          onTap: _starting ? null : () => _takePhoto(sheet: sheet),
          child: Container(
            height: 150,
            decoration: BoxDecoration(
              color: _soft,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: _line),
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Icon(sheet ? Icons.description_outlined : Icons.photo_camera_outlined, size: 34, color: kNavy),
                const SizedBox(height: 8),
                Text(
                  tr('TAKE PHOTO'),
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                    letterSpacing: notEnglish ? 0 : 1.2,
                    color: kNavy,
                  ),
                ),
                const SizedBox(height: 2),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Text(
                    sheet ? tr('The whole Trip Sheet, flat and readable') : tr('Point the camera at the odometer'),
                    textAlign: TextAlign.center,
                    style: const TextStyle(fontSize: 12.5, color: _muted),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        GestureDetector(
          key: Key('$name-preview'),
          onTap: () => _viewPhoto(path, sheet ? tr('Trip Sheet photo') : tr('Odometer photo')),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(16),
            child: Hero(
              tag: path,
              child: Image.file(
                File(path),
                height: 200,
                fit: BoxFit.cover,
                frameBuilder: fadeInFrame,
                errorBuilder: (_, _, _) => Container(
                  height: 200,
                  color: _soft,
                  alignment: Alignment.center,
                  child: Text(tr('Photo taken'), style: TextStyle(color: _muted)),
                ),
              ),
            ),
          ),
        ),
        const SizedBox(height: 6),
        Row(
          children: [
            Expanded(
              child: Text(
                sheet ? tr('Tap the photo to check it can be read') : tr('Tap the photo to check the numbers'),
                style: const TextStyle(fontSize: 12.5, color: _muted),
              ),
            ),
            TextButton.icon(
              key: Key('$name-retake'),
              onPressed: _starting ? null : () => _takePhoto(sheet: sheet),
              icon: const Icon(Icons.refresh, size: 18),
              label: Text(tr('Retake'), style: TextStyle(fontWeight: FontWeight.w600)),
              style: TextButton.styleFrom(foregroundColor: kNavy),
            ),
          ],
        ),
      ],
    );
  }
}
