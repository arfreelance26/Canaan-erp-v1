import 'dart:math' as math;
import 'dart:io';

import 'package:flutter/material.dart';

import '../l10n.dart';
import '../pill.dart';
import '../theme.dart';
import '../motion.dart';
import '../number_pad.dart';
import '../trips/start_trip_page.dart' show parseOdometer, takeOdometerPhoto;
import '../trips/trip_service.dart' show TripProblem;
import '../trips/update_expenses_page.dart' show rupees;
import 'fuel_service.dart';
import 'fuel_tab.dart' show moneyText;

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);
const _go = Color(0xFF12805C);
const _red = Color(0xFFB42318);

/// The three photos of a fill (user, 2026-12-19), in the order they're taken.
enum FuelPhoto { odometer, pump, bill }

/// The litres typed, or null if empty. Throws [FormatException] with a message
/// for the driver when it isn't sensible.
double? parseLitres(String text) {
  final t = text.trim();
  if (t.isEmpty) return null;
  final v = double.tryParse(t);
  if (v == null || !RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(t)) {
    throw FormatException(tr('Type the litres as a number, like 210 or 210.5.'));
  }
  if (v <= 0) throw FormatException(tr('The litres must be more than 0.'));
  if (v > litresMax) throw FormatException(tr('That is too many litres. Check the number.'));
  return v;
}

/// The diesel rate per litre typed, or null if empty. Throws [FormatException]
/// with a message for the driver when it isn't sensible.
double? parseRate(String text) {
  final t = text.trim();
  if (t.isEmpty) return null;
  final v = double.tryParse(t);
  if (v == null || !RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(t)) {
    throw FormatException(tr('Type the rate as a number, like 92 or 92.50.'));
  }
  if (v <= 0) throw FormatException(tr('The rate must be more than ₹0.'));
  if (v > rateMax) throw FormatException(tr('That rate is too high. Check the number.'));
  return v;
}

/// The rupees typed from the bill, or null if empty. Throws [FormatException]
/// with a message for the driver when it isn't sensible.
double? parseAmount(String text) {
  final t = text.trim();
  if (t.isEmpty) return null;
  final v = double.tryParse(t);
  if (v == null || !RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(t)) {
    throw FormatException(tr('Type the bill amount as a number, like 19500 or 19500.50.'));
  }
  if (v <= 0) throw FormatException(tr('The bill amount must be more than ₹0.'));
  if (v > amountMax) throw FormatException(tr('That bill amount is too big. Check the number.'));
  return v;
}

/// "low" (below the truck's last reading), "high" (far above it), else null.
String? fuelKmCheck(FuelTruck? truck, int? km) {
  final ref = truck?.refKm;
  if (ref == null || km == null) return null;
  if (km < ref) return 'low';
  if (km > ref + fuelKmJump) return 'high';
  return null;
}

/// The litres to expect for the km since the truck's last fill, at its usual
/// km per litre (user, 2026-12-20); null when that can't be worked out.
double? expectedLitres(FuelTruck? truck, int? km) {
  final from = truck?.lastFillKm, avg = truck?.avgKmpl;
  if (km == null || from == null || avg == null || avg <= 0 || km <= from) return null;
  final litres = (km - from) / avg;
  return litres > litresMax ? null : litres;
}

/// "less than the last diesel fill (X km)" / "...the truck's last reading (X km)".
String _lowText(FuelTruck truck, {required bool dialog, Fluid fluid = Fluid.diesel}) {
  final km = {'km': rupees(truck.refKm!)};
  if (truck.lastFillKm != null && fluid == Fluid.adblue) {
    return dialog
        ? tr('It is less than the last AdBlue fill ({km} km). Look at the meter again.', km)
        : "${tr('This is less than the last AdBlue fill ({km} km).', km)} ${tr('Look at the meter again.')}";
  }
  if (truck.lastFillKm != null) {
    return dialog
        ? tr('It is less than the last diesel fill ({km} km). Look at the meter again.', km)
        : "${tr('This is less than the last diesel fill ({km} km).', km)} ${tr('Look at the meter again.')}";
  }
  return dialog
      ? tr("It is less than the truck's last reading ({km} km). Look at the meter again.", km)
      : "${tr("This is less than the truck's last reading ({km} km).", km)} ${tr('Look at the meter again.')}";
}

/// Fill Diesel: pick the truck, photograph the odometer, the pump's screen and
/// the bill, type the km and litres, send. Pops true when sent.
class FillDieselPage extends StatefulWidget {
  const FillDieselPage({
    super.key,
    required this.service,
    this.fluid = Fluid.diesel,
    this.takePhoto = takeOdometerPhoto,
    this.onLoggedOut,
  });

  final FuelService service;

  /// Fill AdBlue is this same page (user, 2026-12-20): photo 2 may be the pump
  /// or the AdBlue cans, and no expected litres.
  final Fluid fluid;
  final Future<String?> Function() takePhoto;
  final VoidCallback? onLoggedOut;

  @override
  State<FillDieselPage> createState() => _FillDieselPageState();
}

class _FillDieselPageState extends State<FillDieselPage> with SingleTickerProviderStateMixin {
  bool get _blue => widget.fluid == Fluid.adblue;

  // SEND TO OFFICE: the plane flies from the left to the right while the fill
  // goes, then the page closes onto the Fuel tab (user, 2026-12-20).
  late final AnimationController _fly = AnimationController(vsync: this, duration: const Duration(milliseconds: 750));

  final _km = TextEditingController();
  final _litres = TextEditingController();
  final _amount = TextEditingController();
  final _rate = TextEditingController();
  final _photos = <FuelPhoto, String>{};
  List<FuelTruck>? _trucks;
  FuelTruck? _truck;
  String? _loadError;
  String? _errorText;
  int _errorSeq = 0; // a new number replays the paper note, even for the same words
  String? get _error => _errorText;
  set _error(String? v) {
    if (v != null) _errorSeq++;
    _errorText = v;
  }

  bool _sending = false;

  // Our own big number keypad (user, 2026-12-20) instead of the phone's
  // keyboard: the box being typed into, and NEXT goes through them in order.
  TextEditingController? _active;
  final _boxKeys = <TextEditingController, GlobalKey>{};
  List<TextEditingController> get _order => [_rate, _km, _litres, _amount];
  int _maxLength(TextEditingController c) => c == _amount ? 9 : (c == _rate ? 6 : 7);

  @override
  void initState() {
    super.initState();
    _loadTrucks();
  }

  @override
  void dispose() {
    _fly.dispose();
    _km.dispose();
    _litres.dispose();
    _amount.dispose();
    _rate.dispose();
    super.dispose();
  }

  Future<void> _loadTrucks() async {
    setState(() => _loadError = null);
    try {
      final r = await widget.service.trucks();
      if (!mounted) return;
      setState(() {
        _trucks = r.trucks;
        _truck = r.trucks.where((t) => t.id == r.ownTruckId).firstOrNull;
        _fillRate();
      });
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) setState(() => _loadError = e.message);
    } catch (_) {
      if (mounted) setState(() => _loadError = tr("Couldn't load the trucks"));
    }
  }

  Future<void> _take(FuelPhoto which) async {
    setState(() {
      _error = null;
      _active = null;
    });
    try {
      final path = await widget.takePhoto();
      if (path != null && mounted) setState(() => _photos[which] = path);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't open the camera. Please allow camera access and try again."));
    }
  }

  void _view(String path, String title) {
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

  Future<void> _pickTruck() async {
    final trucks = _trucks;
    if (trucks == null || _sending) return;
    FocusScope.of(context).unfocus();
    setState(() => _active = null);
    final picked = await showModalBottomSheet<FuelTruck>(
      context: context,
      sheetAnimationStyle: sheetMotion,
      isScrollControlled: true,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (_) => _TruckPicker(trucks: trucks, selected: _truck?.id),
    );
    if (picked != null && mounted) {
      setState(() {
        _truck = picked;
        _error = null;
        _fillRate();
      });
    }
  }

  /// AdBlue: the truck's starting rate goes in the rate box, as in the ERP's
  /// AdBlue form (user, 2026-12-20) - unless the driver typed their own.
  String? _filledRate;
  void _fillRate() {
    if (!_blue || (_rate.text.isNotEmpty && _rate.text != _filledRate)) return;
    final rate = _truck?.rate;
    _filledRate = rate?.toStringAsFixed(2);
    _rate.text = _filledRate ?? '';
  }

  /// Under the rate box while it still holds the filled-in rate.
  Widget _rateNote() {
    final from = _truck?.rateFrom;
    if (!_blue || from == null || _filledRate == null || _rate.text != _filledRate) return const SizedBox.shrink();
    final text = from.startsWith('maker:')
        ? tr("From {maker}'s AdBlue rate. Change it if you paid a different rate.", {'maker': from.substring(6)})
        : tr("From this truck's last AdBlue fill. Change it if you paid a different rate.");
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Text(
        text,
        key: const Key('fuel-rate-note'),
        style: const TextStyle(fontSize: 13, color: _muted),
      ),
    );
  }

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

  /// A keypad key: a digit, ".", "⌫" or "next".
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
    final next = typeOnPad(c.text, key, decimals: c != _km, maxLength: _maxLength(c)); // whole km
    if (next == null) return;
    c.text = next;
    setState(() => _error = null);
  }

  Future<void> _send() async {
    FocusScope.of(context).unfocus();
    setState(() => _active = null);
    final int? km;
    final double? litres;
    final double? amount;
    final double? rate;
    try {
      rate = parseRate(_rate.text);
      km = parseOdometer(_km.text);
      litres = parseLitres(_litres.text);
      amount = parseAmount(_amount.text);
    } on FormatException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    final String? missing = _truck == null
        ? tr('Pick the truck.')
        : rate == null
        ? (_blue ? tr('Type the AdBlue rate per litre.') : tr('Type the diesel rate per litre.'))
        : !_photos.containsKey(FuelPhoto.odometer)
        ? tr('Take a photo of the odometer.')
        : km == null
        ? tr('Type the km shown on the meter.')
        : !_photos.containsKey(FuelPhoto.pump)
        ? (_blue ? tr('Take a photo of the AdBlue pump or cans.') : tr('Take a photo of the diesel pump.'))
        : litres == null
        ? (_blue ? tr('Type the litres of AdBlue filled.') : tr('Type the litres shown on the pump.'))
        : !_photos.containsKey(FuelPhoto.bill)
        ? tr('Take a photo of the bill.')
        : amount == null
        ? tr('Type the rupees shown on the bill.')
        : null;
    if (missing != null) {
      setState(() => _error = missing);
      return;
    }
    final check = fuelKmCheck(_truck, km);
    if (check != null && !await _isCorrect(km!, check)) return;
    if (!mounted) return;
    setState(() {
      _error = null;
      _sending = true;
    });
    final navigator = Navigator.of(context);
    final overlay = Overlay.of(context, rootOverlay: true);
    final flight = _fly.forward(from: 0);
    try {
      await widget.service.addFill(
        truckId: _truck!.id,
        km: km!,
        litres: litres!,
        amount: amount!,
        rate: rate!,
        odometerPhoto: _photos[FuelPhoto.odometer]!,
        pumpPhoto: _photos[FuelPhoto.pump]!,
        billPhoto: _photos[FuelPhoto.bill]!,
      );
    } on TripProblem catch (e) {
      if (e.loggedOut) widget.onLoggedOut?.call();
      if (mounted) {
        _fly.reverse(); // back to the left
        setState(() {
          _sending = false;
          _error = e.message;
        });
      }
      return;
    } catch (_) {
      if (mounted) {
        _fly.reverse();
        setState(() {
          _sending = false;
          _error = _blue
              ? tr("Couldn't send the AdBlue fill. Please try again.")
              : tr("Couldn't send the diesel fill. Please try again.");
        });
      }
      return;
    }
    await flight; // land on the right first
    showPill(overlay, _blue ? tr('AdBlue fill sent to the office.') : tr('Diesel fill sent to the office.'));
    navigator.pop(true);
  }

  /// The km looks wrong: "Is 1 km correct?" CHANGE / YES, CORRECT.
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
        content: Text(
          check == 'low'
              ? _lowText(_truck!, dialog: true, fluid: widget.fluid)
              : tr('It looks too high. Check for an extra digit.'),
          style: const TextStyle(fontSize: 15, color: _muted),
        ),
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
                  child: Text(tr('CHANGE'), style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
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
                  child: Text(tr('YES, CORRECT'), style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
                ),
              ),
            ],
          ),
        ],
      ),
    );
    return r == true;
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: _active == null,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) setState(() => _active = null); // Back closes the keypad first
      },
      child: _page(),
    );
  }

  Widget _page() {
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        foregroundColor: kNavy,
        title: Text(
          _blue ? tr('Fill AdBlue') : tr('Fill Diesel'),
          style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: kNavy),
        ),
      ),
      body: SafeArea(
        child: _trucks == null
            ? Center(
                child: _loadError == null
                    ? const CircularProgressIndicator(color: kNavy)
                    : Padding(
                        padding: const EdgeInsets.all(24),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              _loadError!,
                              textAlign: TextAlign.center,
                              style: const TextStyle(fontSize: 15, color: _muted),
                            ),
                            const SizedBox(height: 12),
                            OutlinedButton(onPressed: _loadTrucks, child: Text(tr('Try again'))),
                          ],
                        ),
                      ),
              )
            : Column(
                children: [
                  Expanded(
                    child: ListView(
                      key: const Key('fuel-page'),
                      // Build the whole (short) form, so NEXT can scroll to a box far below
                      // the tall photos (user, 2026-12-20).
                      cacheExtent: 5000,
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
                      children: [
                        _label(tr('TRUCK')),
                        const SizedBox(height: 10),
                        _truckBox(),
                        const SizedBox(height: 24),
                        // Before the odometer (user, 2026-12-20).
                        _label(_blue ? tr('ADBLUE RATE PER LITRE') : tr('DIESEL RATE PER LITRE')),
                        const SizedBox(height: 10),
                        _numberField(
                          key: const Key('fuel-rate-box'),
                          controller: _rate,
                          hint: _blue ? 'e.g. 85.00' : 'e.g. 92.50',
                          prefix: '₹ ',
                          suffix: tr('per litre'),
                        ),
                        SmoothSize(child: _rateNote()),
                        const SizedBox(height: 24),
                        _label(tr('1. ODOMETER')),
                        const SizedBox(height: 10),
                        _photoBox(FuelPhoto.odometer),
                        const SizedBox(height: 12),
                        _numberField(key: const Key('fuel-km'), controller: _km, hint: 'e.g. 125430', suffix: 'km'),
                        const SizedBox(height: 8),
                        SmoothSize(child: _kmHint()),
                        const SizedBox(height: 24),
                        _label(_blue ? tr('2. ADBLUE PUMP OR CANS') : tr('2. DIESEL PUMP')),
                        const SizedBox(height: 10),
                        _photoBox(FuelPhoto.pump),
                        const SizedBox(height: 12),
                        _numberField(
                          key: const Key('fuel-litres'),
                          controller: _litres,
                          hint: _blue ? 'e.g. 20' : 'e.g. 210.5',
                          suffix: tr('litres'),
                        ),
                        // Expected litres only for diesel (user, 2026-12-20).
                        if (!_blue) SmoothSize(child: _expectedHint()),
                        const SizedBox(height: 24),
                        _label(tr('3. PAYMENT BILL')),
                        const SizedBox(height: 10),
                        _photoBox(FuelPhoto.bill),
                        const SizedBox(height: 12),
                        _numberField(
                          key: const Key('fuel-amount'),
                          controller: _amount,
                          hint: _blue ? 'e.g. 1800' : 'e.g. 19500',
                          prefix: '₹ ',
                          suffix: '',
                        ),
                        SmoothSize(child: _rateHint()),
                      ],
                    ),
                  ),
                  if (_error != null)
                    // Pops up, then crumples like paper and falls away (user, 2026-12-20).
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
                      child: CrumpleNote(
                        key: ValueKey(_errorSeq),
                        message: _error!,
                        onGone: () {
                          if (mounted) setState(() => _error = null);
                        },
                      ),
                    ),
                  // The keypad rises from the bottom in place of SEND and sinks
                  // back (user, 2026-12-20); the form above makes room smoothly.
                  PadOrButton(
                    pad: _active != null ? _keypad() : null,
                    button: Padding(
                      key: const ValueKey('send'),
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
                      // Blue pill like FILL DIESEL (user, 2026-12-19).
                      child: Pressable(
                        enabled: !_sending,
                        child: AnimatedOpacity(
                          duration: const Duration(milliseconds: 150),
                          opacity: _sending ? 0.7 : 1,
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(100),
                              gradient: const LinearGradient(
                                colors: [Color(0xFF2A4470), kNavy],
                                begin: Alignment.topLeft,
                                end: Alignment.bottomRight,
                              ),
                              boxShadow: [
                                BoxShadow(
                                  color: kNavy.withValues(alpha: 0.28),
                                  blurRadius: 16,
                                  offset: const Offset(0, 6),
                                ),
                              ],
                            ),
                            child: Material(
                              color: Colors.transparent,
                              shape: const StadiumBorder(),
                              clipBehavior: Clip.antiAlias,
                              child: InkWell(
                                key: const Key('fuel-send'),
                                onTap: _sending ? null : _send,
                                // The plane on the left, the words in the middle; on
                                // send the plane flies to the right and the words fade.
                                child: SizedBox(
                                  width: double.infinity,
                                  height: 62,
                                  child: LayoutBuilder(
                                    builder: (context, box) => AnimatedBuilder(
                                      animation: _fly,
                                      builder: (context, _) {
                                        final t = Curves.easeInOutCubic.transform(_fly.value);
                                        final landed = _fly.isCompleted && _sending;
                                        return Stack(
                                          fit: StackFit.expand,
                                          alignment: Alignment.center,
                                          children: [
                                            Opacity(
                                              opacity: (1 - t * 1.6).clamp(0.0, 1.0),
                                              child: Container(
                                                alignment: Alignment.center,
                                                padding: const EdgeInsets.symmetric(horizontal: 64),
                                                child: Text(
                                                  tr('SEND TO OFFICE'),
                                                  maxLines: 1,
                                                  overflow: TextOverflow.ellipsis,
                                                  style: TextStyle(
                                                    fontSize: 17,
                                                    fontWeight: FontWeight.w800,
                                                    color: Colors.white,
                                                    letterSpacing: notEnglish ? 0 : 1.2,
                                                  ),
                                                ),
                                              ),
                                            ),
                                            Positioned(
                                              left: 8 + t * (box.maxWidth - 16 - 46),
                                              top: 8,
                                              child: Container(
                                                key: const Key('fuel-plane'),
                                                width: 46,
                                                height: 46,
                                                decoration: const BoxDecoration(color: kGold, shape: BoxShape.circle),
                                                child: landed
                                                    // Still waiting for the office: a spinner where it landed.
                                                    ? const Padding(
                                                        padding: EdgeInsets.all(13),
                                                        child: CircularProgressIndicator(
                                                          strokeWidth: 2.2,
                                                          color: kNavy,
                                                        ),
                                                      )
                                                    : const Icon(Icons.send_rounded, color: kNavy, size: 22),
                                              ),
                                            ),
                                          ],
                                        );
                                      },
                                    ),
                                  ),
                                ),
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

  Widget _label(String text) => Text(
    text,
    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: notEnglish ? 0 : 1.3, color: _muted),
  );

  Widget _truckBox() => Pressable(child: _truckBoxBody());

  Widget _truckBoxBody() => InkWell(
    key: const Key('fuel-truck'),
    borderRadius: BorderRadius.circular(14),
    onTap: _pickTruck,
    child: Container(
      padding: const EdgeInsets.fromLTRB(16, 14, 12, 14),
      decoration: BoxDecoration(
        color: _soft,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: _line),
      ),
      child: Row(
        children: [
          const Icon(Icons.local_shipping_outlined, color: kNavy, size: 26),
          const SizedBox(width: 12),
          Expanded(
            child: Swap(
              alignment: Alignment.centerLeft,
              child: Text(
                _truck?.number ?? tr('Pick the truck'),
                key: ValueKey(_truck?.id),
                style: TextStyle(fontSize: 19, fontWeight: FontWeight.w700, color: _truck == null ? _muted : kNavy),
              ),
            ),
          ),
          Text(
            tr('Change'),
            style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: kNavy),
          ),
          const Icon(Icons.expand_more_rounded, color: kNavy),
        ],
      ),
    ),
  );

  /// A number box: tapping it opens our keypad (no phone keyboard).
  Widget _numberField({
    required Key key,
    required TextEditingController controller,
    required String hint,
    required String suffix,
    String? prefix,
  }) => KeyedSubtree(
    key: _boxKeys.putIfAbsent(controller, GlobalKey.new),
    child: NumberBox(
      tapKey: key,
      text: controller.text,
      hint: hint,
      prefix: prefix,
      suffix: suffix,
      active: _active == controller,
      onTap: _sending ? null : () => _open(controller),
    ),
  );

  /// The keypad: "." for all but km; NEXT goes to the next box, DONE closes.
  Widget _keypad() {
    final c = _active!;
    return NumberPad(decimals: c != _km, last: _order.indexOf(c) == _order.length - 1, onKey: _press);
  }

  /// Under the litres: "Expected: about 85 litres (290 km at 3.4 km/L)".
  Widget _expectedHint() {
    int? km;
    try {
      km = parseOdometer(_km.text);
    } on FormatException {
      km = null;
    }
    final truck = _truck;
    final litres = expectedLitres(truck, km);
    if (truck == null || litres == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 8, left: 4),
      child: Text.rich(
        key: const Key('fuel-expected'),
        TextSpan(
          text: tr('Expected: '),
          children: [
            TextSpan(
              text: tr('about {litres} litres', {'litres': litres.round().toString()}),
              style: const TextStyle(fontWeight: FontWeight.w700, color: kNavy),
            ),
            TextSpan(
              text:
                  ' (${tr('{km} km at {kmpl} km/L', {'km': rupees(km! - truck.lastFillKm!), 'kmpl': truck.avgKmpl!.toStringAsFixed(1)})})',
              style: const TextStyle(color: _muted),
            ),
          ],
        ),
        style: const TextStyle(fontSize: 13.5, color: kNavy),
      ),
    );
  }

  /// Under the bill amount: "₹92.50 per litre", so a slip in the rupees or the
  /// litres shows before sending.
  Widget _rateHint() {
    double? litres, amount, rate;
    try {
      litres = parseLitres(_litres.text);
      amount = parseAmount(_amount.text);
      rate = parseRate(_rate.text);
    } on FormatException {
      return const SizedBox.shrink();
    }
    if (litres == null) return const SizedBox.shrink();
    if (rate == null) {
      if (amount == null) return const SizedBox.shrink();
      return Padding(
        padding: const EdgeInsets.only(top: 8, left: 4),
        child: Text(
          tr('₹{rate} per litre', {'rate': (amount / litres).toStringAsFixed(2)}),
          key: const Key('fuel-rate'),
          style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: _muted),
        ),
      );
    }
    // Expected amount (user, 2026-12-20): rate × litres, shown before the bill
    // amount is typed; red when the typed amount is off by more than ₹2 or 1%.
    final expected = rate * litres;
    final off = amount != null && (amount - expected).abs() > (expected * 0.01 < 2 ? 2 : expected * 0.01);
    return Padding(
      padding: const EdgeInsets.only(top: 8, left: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text.rich(
            key: const Key('fuel-expected-amount'),
            TextSpan(
              text: tr('Expected: '),
              children: [
                TextSpan(
                  text: moneyText(expected),
                  style: const TextStyle(fontWeight: FontWeight.w700, color: kNavy),
                ),
                TextSpan(
                  text: ' (₹${rate.toStringAsFixed(2)} × ${litresText(litres)} L)',
                  style: const TextStyle(color: _muted),
                ),
              ],
            ),
            style: const TextStyle(fontSize: 13.5, color: kNavy),
          ),
          if (off)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                tr('This does not match the bill amount. Check the rate, litres and amount.'),
                key: const Key('fuel-rate'),
                style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: _red),
              ),
            ),
        ],
      ),
    );
  }

  /// Under the km box: the truck's last reading, or a red line when the km looks wrong.
  Widget _kmHint() {
    int? km;
    try {
      km = parseOdometer(_km.text);
    } on FormatException {
      km = null;
    }
    var check = fuelKmCheck(_truck, km);
    // Still typing: "10" is less than 10,44,596 only until the rest is typed.
    if (check == 'low' && _km.text.trim().length < '${_truck!.refKm}'.length) check = null;
    final last = _truck?.lastKm;
    if (check != null) {
      return Text(
        check == 'low'
            ? _lowText(_truck!, dialog: false, fluid: widget.fluid)
            : tr('This looks too high. Check for an extra digit.'),
        key: const Key('fuel-km-hint'),
        style: const TextStyle(fontSize: 12.5, color: _red, fontWeight: FontWeight.w600),
      );
    }
    // The truck's last diesel fill (user, 2026-12-20); a truck never filled
    // yet shows its last known reading instead.
    final fillKm = _truck?.lastFillKm, fillDay = _truck?.lastFillDate;
    // AdBlue shows only the last AdBlue fill, never the truck's reading (user, 2026-12-20).
    if (_blue && fillKm == null) {
      return Text(
        tr('No AdBlue fill recorded for this truck yet.'),
        key: const Key('fuel-last-km'),
        style: const TextStyle(fontSize: 13.5, color: _muted),
      );
    }
    if (fillKm == null && last == null) return const SizedBox.shrink();
    final lastLine = Text.rich(
      key: const Key('fuel-last-km'),
      TextSpan(
        text: fillKm == null
            ? tr("Truck's last reading: ")
            : _blue
            ? tr('Last AdBlue fill: ')
            : tr('Last diesel fill: '),
        children: [
          TextSpan(
            text: '${rupees(fillKm ?? last!)} km',
            style: const TextStyle(fontWeight: FontWeight.w700, color: kNavy),
          ),
          TextSpan(text: fillKm != null && fillDay != null ? ' (${fillDay.day} ${monthShort(fillDay.month)})' : '.'),
        ],
      ),
      style: const TextStyle(fontSize: 13.5, color: kNavy),
    );
    // The km driven since that fill (user, 2026-12-20), once the km is typed.
    if (fillKm == null || km == null || km <= fillKm) return lastLine;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        lastLine,
        const SizedBox(height: 4),
        Text.rich(
          key: const Key('fuel-distance'),
          TextSpan(
            text: tr('Distance since last fill: '),
            children: [
              TextSpan(
                text: '${rupees(km - fillKm)} km',
                style: const TextStyle(fontWeight: FontWeight.w700, color: kNavy),
              ),
            ],
          ),
          style: const TextStyle(fontSize: 13.5, color: kNavy),
        ),
      ],
    );
  }

  /// The empty box and the photo cross-fade while the box grows to the
  /// photo's height (user, 2026-12-20).
  Widget _photoBox(FuelPhoto which) => SmoothSize(
    child: Swap(
      // Full width always: the cross-fade alone would let the box shrink to its words.
      child: KeyedSubtree(
        key: ValueKey(_photos[which]),
        child: SizedBox(width: double.infinity, child: _photoBoxBody(which)),
      ),
    ),
  );

  Widget _photoBoxBody(FuelPhoto which) {
    final path = _photos[which];
    final (icon, help, title) = switch (which) {
      FuelPhoto.odometer => (Icons.speed_rounded, tr('Point the camera at the odometer'), tr('Odometer photo')),
      FuelPhoto.pump when _blue => (
        Icons.water_drop_outlined,
        tr('The pump screen, or the AdBlue cans you poured'),
        tr('AdBlue pump or cans photo'),
      ),
      FuelPhoto.pump => (
        Icons.local_gas_station_outlined,
        tr('The pump screen with litres and amount'),
        tr('Diesel pump photo'),
      ),
      FuelPhoto.bill => (Icons.receipt_long_outlined, tr('The whole bill, flat and readable'), tr('Bill photo')),
    };
    if (path == null) {
      return Pressable(
        enabled: !_sending,
        child: InkWell(
          key: Key('${which.name}-photo'),
          borderRadius: BorderRadius.circular(16),
          onTap: _sending ? null : () => _take(which),
          child: Container(
            height: 130,
            decoration: BoxDecoration(
              color: _soft,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: _line),
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Icon(icon, size: 32, color: kNavy),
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
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Text(
                    help,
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
          key: Key('${which.name}-preview'),
          onTap: () => _view(path, title),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(16),
            // All three photos shown whole, standing up (user, 2026-12-20).
            child: Container(
              height: 400,
              color: _soft,
              alignment: Alignment.center,
              // Flies into the full-screen viewer and back.
              child: Hero(
                tag: path,
                child: Image.file(
                  File(path),
                  fit: BoxFit.contain,
                  frameBuilder: fadeInFrame,
                  errorBuilder: (_, _, _) => Text(tr('Photo taken'), style: const TextStyle(color: _muted)),
                ),
              ),
            ),
          ),
        ),
        const SizedBox(height: 4),
        Row(
          children: [
            Expanded(
              child: Text(
                tr('Tap the photo to check it can be read'),
                style: const TextStyle(fontSize: 12.5, color: _muted),
              ),
            ),
            TextButton.icon(
              key: Key('${which.name}-retake'),
              onPressed: _sending ? null : () => _take(which),
              icon: const Icon(Icons.refresh, size: 18),
              label: Text(tr('Retake'), style: const TextStyle(fontWeight: FontWeight.w600)),
              style: TextButton.styleFrom(foregroundColor: kNavy),
            ),
          ],
        ),
      ],
    );
  }
}

/// The trucks to pick from, with a search box (there are many).
class _TruckPicker extends StatefulWidget {
  const _TruckPicker({required this.trucks, this.selected});

  final List<FuelTruck> trucks;
  final int? selected;

  @override
  State<_TruckPicker> createState() => _TruckPickerState();
}

class _TruckPickerState extends State<_TruckPicker> {
  String _q = '';

  @override
  Widget build(BuildContext context) {
    final q = _q.replaceAll(' ', '').toUpperCase();
    final shown = widget.trucks.where((t) => t.number.replaceAll(' ', '').toUpperCase().contains(q)).toList();
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: SizedBox(
        height: MediaQuery.of(context).size.height * 0.75,
        child: Column(
          children: [
            const SizedBox(height: 10),
            Container(
              width: 40,
              height: 4,
              decoration: BoxDecoration(color: _line, borderRadius: BorderRadius.circular(2)),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
              child: TextField(
                key: const Key('truck-search'),
                autofocus: false,
                textCapitalization: TextCapitalization.characters,
                onChanged: (v) => setState(() => _q = v),
                decoration: InputDecoration(
                  hintText: tr('Search truck number'),
                  prefixIcon: const Icon(Icons.search, color: _muted),
                  filled: true,
                  fillColor: _soft,
                  border: OutlineInputBorder(borderRadius: BorderRadius.circular(14), borderSide: BorderSide.none),
                ),
              ),
            ),
            Expanded(
              child: shown.isEmpty
                  ? Center(
                      child: Text(tr('No truck with that number.'), style: const TextStyle(color: _muted)),
                    )
                  : ListView.separated(
                      itemCount: shown.length,
                      separatorBuilder: (_, _) => const Divider(height: 1, color: _line, indent: 16, endIndent: 16),
                      itemBuilder: (_, i) {
                        final t = shown[i];
                        final on = t.id == widget.selected;
                        // Rows slide in one after another as the sheet rises.
                        return Reveal(
                          key: ValueKey('truck-reveal-${t.id}'),
                          index: i,
                          offset: 12,
                          child: ListTile(
                            key: Key('truck-${t.id}'),
                            contentPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 2),
                            title: Text(
                              t.number,
                              style: TextStyle(
                                fontSize: 17,
                                fontWeight: on ? FontWeight.w700 : FontWeight.w600,
                                color: kNavy,
                              ),
                            ),
                            trailing: on ? const PopIn(child: Icon(Icons.check_circle_rounded, color: _go)) : null,
                            onTap: () => Navigator.of(context).pop(t),
                          ),
                        );
                      },
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The red note above SEND: it pops up, stays long enough to read, then
/// crumples into a paper ball in the middle and drops behind the button.
class CrumpleNote extends StatefulWidget {
  const CrumpleNote({super.key, required this.message, required this.onGone});
  final String message;
  final VoidCallback onGone;

  @override
  State<CrumpleNote> createState() => _CrumpleNoteState();
}

class _CrumpleNoteState extends State<CrumpleNote> with SingleTickerProviderStateMixin {
  static const _popMs = 320, _crumpleMs = 520, _fallMs = 560;
  late final int _holdMs = (1800 + widget.message.length * 45).clamp(2400, 5000);
  late final int _total = _popMs + _holdMs + _crumpleMs + _fallMs;
  late final AnimationController _c =
      AnimationController(
          vsync: this,
          duration: Duration(milliseconds: _total),
        )
        ..addStatusListener((s) {
          if (s == AnimationStatus.completed) widget.onGone();
        })
        ..forward();

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  /// 0 → 1 over one stage of the note's life.
  double _stage(int startMs, int lengthMs) => ((_c.value * _total - startMs) / lengthMs).clamp(0.0, 1.0);

  @override
  Widget build(BuildContext context) {
    final card = Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(12, 10, 14, 10),
      decoration: BoxDecoration(
        color: const Color(0xFFFEF3F2),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: const Color(0xFFFECDCA)),
      ),
      child: Row(
        children: [
          Container(
            width: 30,
            height: 30,
            decoration: const BoxDecoration(color: _red, shape: BoxShape.circle),
            child: const Icon(Icons.priority_high_rounded, color: Colors.white, size: 18),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Text(
              widget.message,
              key: const Key('fuel-error'),
              style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: _red, height: 1.3),
            ),
          ),
        ],
      ),
    );
    return LayoutBuilder(
      builder: (context, box) => AnimatedBuilder(
        animation: _c,
        child: card,
        builder: (context, child) {
          final pop = Curves.easeOutBack.transform(_stage(0, _popMs));
          final crumple = Curves.easeInCubic.transform(_stage(_popMs + _holdMs, _crumpleMs));
          final fall = Curves.easeInQuad.transform(_stage(_popMs + _holdMs + _crumpleMs, _fallMs));
          const ball = 46.0;
          final w = box.maxWidth.isFinite ? box.maxWidth : 360.0;
          final sx = (1 - crumple) + crumple * (ball / w);
          final sy = (1 - crumple) + crumple * 0.78;
          final m = Matrix4.identity()
            ..translateByDouble(0, fall * 260, 0, 1)
            ..rotateZ(crumple * 0.35 + fall * 2.6)
            ..scaleByDouble(sx * (0.88 + 0.12 * pop), sy * (0.88 + 0.12 * pop), 1, 1);
          return Align(
            heightFactor: 1 - fall, // the gap closes as the ball falls
            child: Opacity(
              opacity: (pop.clamp(0.0, 1.0)) * (1 - Curves.easeIn.transform(fall)),
              child: Transform(
                alignment: Alignment.center,
                transform: m,
                child: ClipPath(
                  clipper: _PaperClip(crumple),
                  child: CustomPaint(
                    foregroundPainter: _CreasePainter(crumple),
                    child: Opacity(opacity: (1 - crumple * 2.2).clamp(0.0, 1.0), child: child),
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

/// The card's edge turns jagged as it is crushed.
class _PaperClip extends CustomClipper<Path> {
  _PaperClip(this.t);
  final double t;
  static const _bumps = [0.2, 0.9, 0.4, 0.75, 0.1, 0.6, 1.0, 0.3, 0.85, 0.5, 0.15, 0.7];

  @override
  Path getClip(Size size) {
    if (t == 0) return Path()..addRRect(RRect.fromRectAndRadius(Offset.zero & size, const Radius.circular(16)));
    final c = size.center(Offset.zero);
    final path = Path();
    const n = 48;
    for (var i = 0; i < n; i++) {
      final a = i / n * 2 * math.pi;
      // Rounded rectangle edge point in direction a, pushed in by a bump.
      final dx = math.cos(a), dy = math.sin(a);
      final k = math.min(size.width / 2 / dx.abs().clamp(1e-6, 1), size.height / 2 / dy.abs().clamp(1e-6, 1));
      final dent = 1 - t * 0.28 * _bumps[i % _bumps.length];
      final p = c + Offset(dx, dy) * k * dent;
      i == 0 ? path.moveTo(p.dx, p.dy) : path.lineTo(p.dx, p.dy);
    }
    return path..close();
  }

  @override
  bool shouldReclip(_PaperClip old) => old.t != t;
}

/// Fold lines that darken as the paper is crumpled.
class _CreasePainter extends CustomPainter {
  _CreasePainter(this.t);
  final double t;

  @override
  void paint(Canvas canvas, Size size) {
    if (t == 0) return;
    final paint = Paint()
      ..color = _red.withValues(alpha: 0.5 * t)
      ..strokeWidth = 1.2
      ..style = PaintingStyle.stroke;
    final w = size.width, h = size.height;
    final lines = [
      [0.1, 0.2, 0.45, 0.8],
      [0.3, 0.0, 0.6, 1.0],
      [0.55, 0.1, 0.9, 0.7],
      [0.7, 0.9, 0.95, 0.2],
      [0.0, 0.6, 0.35, 0.3],
    ];
    for (final l in lines) {
      canvas.drawLine(Offset(l[0] * w, l[1] * h), Offset(l[2] * w, l[3] * h), paint);
    }
    // A darker shade as it becomes a ball.
    canvas.drawRect(Offset.zero & size, Paint()..color = _red.withValues(alpha: 0.3 * t));
  }

  @override
  bool shouldRepaint(_CreasePainter old) => old.t != t;
}
