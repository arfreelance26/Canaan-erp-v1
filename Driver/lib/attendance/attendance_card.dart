import '../pill.dart';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:geolocator/geolocator.dart';
import 'package:image_picker/image_picker.dart';
import 'package:latlong2/latlong.dart';

import '../theme.dart';
import 'attendance_models.dart';
import 'attendance_service.dart';
import '../l10n.dart';
import '../motion.dart';

/// The Attendance Card on the Dashboard: today's attendance for the signed-in
/// driver, and where they mark it.
///
/// It runs on [LocalAttendanceService] for now (kept on the phone only, lost
/// when the app closes); the ERP has no driver-facing attendance route yet.
/// Pass a server-backed [AttendanceService] once that exists.
class AttendanceCard extends StatefulWidget {
  const AttendanceCard({super.key, required this.driverId, this.service, this.takePhoto, this.getLocation});

  /// The driver's code, e.g. CGI-D001.
  final String driverId;

  final AttendanceService? service;

  /// Opens the front camera and returns the photo's file path, or null if
  /// the driver backs out. Defaults to the phone's camera; tests pass a fake.
  final Future<String?> Function()? takePhoto;

  /// Reads where the phone is. Defaults to the GPS; tests pass a fake.
  final Future<MarkLocation> Function()? getLocation;

  @override
  State<AttendanceCard> createState() => AttendanceCardState();
}

/// The statuses a driver can pick for themselves. Absent, Not Marked and the
/// office's "Leave" stay with the Commercial Manager in the ERP.
const List<AttendanceStatus> kDriverStatuses = [
  AttendanceStatus.present,
  AttendanceStatus.onTrip,
  AttendanceStatus.onHalt,
  AttendanceStatus.onWorkshop,
  AttendanceStatus.onLeave,
  AttendanceStatus.leave,
];

/// The kinds of "present" the I'M PRESENT box offers (user, 2026-12-20).
const List<AttendanceStatus> kPresentKinds = [
  AttendanceStatus.onTrip,
  AttendanceStatus.onHalt,
  AttendanceStatus.onWorkshop,
];

/// These need a selfie and the location; On Leave doesn't.
extension on AttendanceStatus {
  bool get needsSelfie => this == AttendanceStatus.present || kPresentKinds.contains(this);
}

const Color _line = Color(0xFFE6E9EF);
const Color _muted = Color(0xFF8A94A6);

/// Public so the Dashboard can reload it when the driver pulls down.
class AttendanceCardState extends State<AttendanceCard> with WidgetsBindingObserver {
  late final AttendanceService _service = widget.service ?? LocalAttendanceService();
  DriverAttendance? _today;
  AttendanceStatus? _saving; // the status being saved, if any
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _load();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// Back in the app: the office may have changed today's mark meanwhile.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) reload();
  }

  /// Reads today's mark from the server again (Dashboard pull-down, app resumed).
  Future<void> reload() async {
    if (_saving != null) return; // a mark is being saved; it brings its own answer
    await _load();
  }

  Future<void> _load() async {
    try {
      final r = await _service.today(widget.driverId);
      if (mounted) setState(() => _today = r);
    } catch (_) {
      // Keep what's on screen if a reload fails; say so only when there's nothing.
      if (mounted && _today == null) setState(() => _error = tr("Couldn't load today's attendance."));
    }
  }

  bool _onLeave(AttendanceStatus s) => s == AttendanceStatus.leave || s == AttendanceStatus.onLeave;

  /// Button names in capitals, like FILL DIESEL (Tamil and Hindi have none).
  String _caps(String t) => notEnglish ? t : t.toUpperCase();

  /// I'M PRESENT: a small box asks which kind of present (user, 2026-12-20):
  /// On Trip, On Halt or On Workshop. The pick opens the camera and takes the
  /// location, as Mark Present did.
  Future<void> _pickPresent() async {
    if (_saving != null) return;
    final picked = await showAppDialog<AttendanceStatus>(
      context: context,
      builder: (context) => AlertDialog(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              tr('Where are you today?'),
              style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: kNavy),
            ),
            const SizedBox(height: 6),
            Text(
              tr('Next: a selfie and your location.'),
              style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w400, color: _muted),
            ),
          ],
        ),
        contentPadding: const EdgeInsets.fromLTRB(20, 20, 20, 8),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final (i, st) in kPresentKinds.indexed) ...[
              if (i > 0) const SizedBox(height: 14),
              Reveal(
                index: i,
                offset: 8,
                child: _kindButton(
                  context,
                  st,
                  enabled: st != AttendanceStatus.onHalt || (_today?.tripUnderWay ?? false),
                ),
              ),
            ],
          ],
        ),
        actionsPadding: const EdgeInsets.fromLTRB(20, 4, 20, 14),
        actions: [
          TextButton(
            key: const Key('present-cancel'),
            onPressed: () => Navigator.of(context).pop(),
            style: TextButton.styleFrom(foregroundColor: _muted),
            child: Text(tr('CANCEL'), style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
          ),
        ],
      ),
    );
    if (picked != null && mounted) await _mark(picked);
  }

  /// One choice in the I'M PRESENT box, styled like the dashboard cards, with
  /// a faint wash of the status's colour, its icon chip, the name, a line, an arrow.
  Widget _kindButton(BuildContext context, AttendanceStatus st, {bool enabled = true}) {
    final (icon, hint) = switch (st) {
      AttendanceStatus.onTrip => (Icons.local_shipping_outlined, tr('On the road with the truck')),
      // On Halt only during a trip under way (user, 2026-12-21).
      AttendanceStatus.onHalt => (
        Icons.timer_outlined,
        enabled ? tr('Waiting with the truck') : tr('Only during a trip'),
      ),
      _ => (Icons.build_outlined, tr('Truck at the workshop')),
    };
    final c = statusLook(st).color; // the status's own colour, kept soft (user, 2026-12-21)
    final radius = BorderRadius.circular(18);
    final card = Pressable(
      enabled: enabled,
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: radius,
          boxShadow: [BoxShadow(color: kNavy.withValues(alpha: 0.06), blurRadius: 10, offset: const Offset(0, 3))],
        ),
        child: Material(
          color: Color.alphaBlend(c.withValues(alpha: 0.04), Colors.white),
          shape: RoundedRectangleBorder(
            borderRadius: radius,
            side: BorderSide(color: c.withValues(alpha: 0.18)),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            key: Key('present-${st.serverValue}'),
            onTap: enabled ? () => Navigator.of(context).pop(st) : null,
            splashColor: c.withValues(alpha: 0.10),
            highlightColor: c.withValues(alpha: 0.05),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 16, 16, 16),
              child: Row(
                children: [
                  Container(
                    width: 50,
                    height: 50,
                    decoration: BoxDecoration(
                      color: c.withValues(alpha: 0.11),
                      borderRadius: BorderRadius.circular(15),
                    ),
                    child: Icon(icon, color: c.withValues(alpha: 0.85), size: 25),
                  ),
                  const SizedBox(width: 16),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          _caps(tr(st.serverValue)),
                          style: TextStyle(
                            fontSize: 15.5,
                            fontWeight: FontWeight.w800,
                            color: kNavy,
                            letterSpacing: notEnglish ? 0 : 1.0,
                          ),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          hint,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 12.5, color: _muted),
                        ),
                      ],
                    ),
                  ),
                  Icon(Icons.arrow_forward_rounded, size: 20, color: c.withValues(alpha: 0.45)),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    // Greyed out, not hidden, so the driver sees why.
    return enabled ? card : Opacity(opacity: 0.45, child: card);
  }

  /// On Leave: one question first, so a slip of the finger doesn't mark it.
  Future<void> _markLeave() async {
    if (_saving != null) return;
    final yes = await showAppDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.white,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: Text(
          tr('On leave today?'),
          style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: kNavy),
        ),
        content: Text(
          tr("You'll be marked On Leave for {day}.", {'day': longDay(DateTime.now())}),
          style: const TextStyle(fontSize: 15, color: _muted),
        ),
        actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        actions: [
          Row(
            children: [
              Expanded(
                child: OutlinedButton(
                  key: const Key('leave-cancel'),
                  onPressed: () => Navigator.of(context).pop(false),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: kNavy,
                    minimumSize: const Size.fromHeight(50),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                  child: Text(tr('CANCEL'), style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton(
                  key: const Key('leave-yes'),
                  onPressed: () => Navigator.of(context).pop(true),
                  style: FilledButton.styleFrom(
                    backgroundColor: kNavy,
                    minimumSize: const Size.fromHeight(50),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Text(
                      tr('YES, ON LEAVE'),
                      maxLines: 1,
                      style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
    if (yes == true && mounted) await _mark(AttendanceStatus.leave); // the ERP's "Leave"
  }

  Future<void> _mark(AttendanceStatus status) async {
    if (_saving != null || _today?.status == status) return;
    setState(() {
      _saving = status;
      _error = null;
    });
    try {
      // Marking Present needs where the driver is and a selfie from the
      // front camera. Location first, so its permission question comes
      // before the camera opens.
      String? photo;
      MarkLocation? location;
      if (status.needsSelfie) {
        try {
          location = await (widget.getLocation ?? currentLocation)();
        } on LocationProblem catch (e) {
          if (mounted) setState(() => _error = e.message);
          return;
        } catch (_) {
          if (mounted) setState(() => _error = tr("Couldn't find your location. Please try again."));
          return;
        }
        try {
          photo = await (widget.takePhoto ?? takeFrontCameraPhoto)();
        } catch (_) {
          if (mounted) {
            setState(() => _error = tr("Couldn't open the camera. Please allow camera access and try again."));
          }
          return;
        }
        if (photo == null) return; // backed out of the camera
      }
      final r = await _service.mark(widget.driverId, status, photoPath: photo, location: location);
      if (!mounted) return;
      setState(() => _today = r);
      showPill(
        Overlay.of(context, rootOverlay: true),
        tr('Marked {status} at {time}', {'status': tr(status.serverValue), 'time': formatTime(r.checkInTime!)}),
      );
    } on AttendanceProblem catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = tr("Couldn't mark attendance. Please try again."));
    } finally {
      if (mounted) setState(() => _saving = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final today = _today;
    final status = today?.status ?? AttendanceStatus.notMarked;
    final marked = status.isMarked;
    final look = statusLook(status);

    return Container(
      width: double.infinity,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: _line),
        boxShadow: [
          BoxShadow(color: kNavy.withValues(alpha: 0.07), blurRadius: 24, offset: const Offset(0, 10)),
          BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
        ],
      ),
      child: Stack(
        children: [
          // A soft glow in the corner, in the status colour (gold before marking)
          Positioned(
            top: -70,
            right: -50,
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 400),
              width: 200,
              height: 200,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                gradient: RadialGradient(
                  colors: [(marked ? look.color : kGold).withValues(alpha: 0.12), Colors.transparent],
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 18, 20, 18),
            // Loading → loaded cross-fades; the card grows smoothly when the
            // selfie and map or an error appear (user, 2026-12-20).
            child: SmoothSize(
              child: Swap(
                child: today == null && _error == null
                    ? const SizedBox(
                        key: ValueKey('loading'),
                        height: 120,
                        child: Center(child: CircularProgressIndicator(color: kNavy, strokeWidth: 2.5)),
                      )
                    : Column(
                        key: const ValueKey('loaded'),
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _header(status, today),
                          if (today?.photoPath != null)
                            Reveal(offset: 10, scale: 0.97, child: _proof(today!))
                          else
                            const SizedBox(height: 24),
                          if (_error != null)
                            Reveal(
                              key: ValueKey(_error),
                              offset: 6,
                              child: Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: Text(
                                  _error!,
                                  textAlign: TextAlign.center,
                                  style: const TextStyle(fontSize: 12.5, color: Color(0xFFC62828)),
                                ),
                              ),
                            ),
                          Swap(
                            child: KeyedSubtree(key: ValueKey(marked), child: _primaryButton(status)),
                          ),
                        ],
                      ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// tr("ATTENDANCE") with a gold icon chip, today's status under it, and the
  /// date as a pill.
  Widget _header(AttendanceStatus status, DriverAttendance? today) {
    return Row(
      children: [
        Container(
          width: 40,
          height: 40,
          decoration: BoxDecoration(color: kGold.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(12)),
          child: const Icon(Icons.fingerprint_rounded, size: 22, color: Color(0xFFA9831F)),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                tr('ATTENDANCE'),
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w700,
                  letterSpacing: notEnglish ? 0 : 1.4,
                  color: kNavy,
                ),
              ),
              const SizedBox(height: 3),
              _statusLine(status, today),
              // The driver marked it, then the office changed it (user, 2026-12-21).
              SmoothSize(
                alignment: Alignment.topLeft,
                child: today != null && today.changedByOffice
                    ? Padding(
                        key: const Key('changed-by-office'),
                        padding: const EdgeInsets.only(top: 4),
                        child: Row(
                          children: [
                            const Icon(Icons.info_outline_rounded, size: 13, color: Color(0xFFA9831F)),
                            const SizedBox(width: 4),
                            Flexible(
                              child: Text(
                                tr('Changed by the office'),
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 11.5,
                                  fontWeight: FontWeight.w600,
                                  color: Color(0xFFA9831F),
                                ),
                              ),
                            ),
                          ],
                        ),
                      )
                    : const SizedBox(width: double.infinity),
              ),
            ],
          ),
        ),
        _dateTile(DateTime.now()),
      ],
    );
  }

  /// Today as a small calendar tile: SUN / 20 / DEC.
  Widget _dateTile(DateTime d) {
    String up(String t) => notEnglish ? t : t.toUpperCase();
    const small = TextStyle(fontSize: 9.5, fontWeight: FontWeight.w700, color: _muted, letterSpacing: 0.8);
    return Container(
      key: const Key('attendance-date'),
      width: 50,
      padding: const EdgeInsets.symmetric(vertical: 6),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: _line),
        boxShadow: [BoxShadow(color: kNavy.withValues(alpha: 0.05), blurRadius: 6, offset: const Offset(0, 2))],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          FittedBox(
            fit: BoxFit.scaleDown,
            child: Text(up(weekdayShort(d.weekday)), style: small),
          ),
          Text(
            '${d.day}',
            style: const TextStyle(fontSize: 19, height: 1.15, fontWeight: FontWeight.w800, color: kNavy),
          ),
          FittedBox(
            fit: BoxFit.scaleDown,
            child: Text(up(monthShort(d.month)), style: small.copyWith(color: const Color(0xFFA9831F))),
          ),
        ],
      ),
    );
  }

  /// Proof of today's mark: a passport-size selfie beside a small map
  /// pinned where the driver was, with the coordinates under them.
  Widget _proof(DriverAttendance today) {
    const height = 132.0;
    final lat = today.latitude, lon = today.longitude;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            height: height,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // Passport photo shape: 35 × 45
                AspectRatio(
                  aspectRatio: 35 / 45,
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: Image.file(
                      File(today.photoPath!),
                      fit: BoxFit.cover,
                      frameBuilder: fadeInFrame,
                      errorBuilder: (context, error, stack) => Container(
                        color: const Color(0xFFF3F5F9),
                        alignment: Alignment.center,
                        child: const Icon(Icons.person_outline_rounded, color: _muted),
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: lat != null && lon != null
                        ? MarkMap(latitude: lat, longitude: lon)
                        : Container(
                            color: const Color(0xFFF3F5F9),
                            alignment: Alignment.center,
                            child: Text(tr('No location'), style: TextStyle(fontSize: 12, color: _muted)),
                          ),
                  ),
                ),
              ],
            ),
          ),
          if (lat != null && lon != null) ...[
            const SizedBox(height: 8),
            Row(
              children: [
                const Icon(Icons.location_on_outlined, size: 14, color: _muted),
                const SizedBox(width: 4),
                Expanded(
                  child: Text(
                    '${lat.toStringAsFixed(5)}, ${lon.toStringAsFixed(5)}'
                    '${today.accuracyMeters != null ? ' · within ${today.accuracyMeters!.round()} m' : ''}',
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11.5, color: _muted),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  /// Today's status as a quiet line: a small coloured dot and the words.
  Widget _statusLine(AttendanceStatus status, DriverAttendance? today) {
    final marked = status.isMarked;
    final color = marked ? statusLook(status).color : kGold; // gold: still to do today
    return Row(
      children: [
        AnimatedContainer(
          duration: Motion.quick,
          width: 6,
          height: 6,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Flexible(
          child: Swap(
            alignment: Alignment.centerLeft,
            child: Text(
              marked
                  ? '${tr(status.serverValue)} · ${formatTime(today!.checkInTime ?? '00:00')}'
                  : tr('Not marked yet'),
              key: ValueKey('${status.serverValue}|${today?.checkInTime}'),
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: _muted),
            ),
          ),
        ),
      ],
    );
  }

  /// I'm Present and On Leave, or a calm "marked" bar once today is done.
  Widget _primaryButton(AttendanceStatus status) {
    final marked = status.isMarked;
    final look = statusLook(status);

    if (marked) {
      return Container(
        height: 58,
        decoration: BoxDecoration(
          color: look.color.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(100),
          border: Border.all(color: look.color.withValues(alpha: 0.25)),
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            PopIn(
              from: 0.4,
              child: Icon(_onLeave(status) ? look.icon : Icons.verified_rounded, color: look.color, size: 20),
            ),
            const SizedBox(width: 8),
            Text(
              _onLeave(status) ? tr("You're on leave today") : tr("You're marked for today"),
              style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: look.color),
            ),
          ],
        ),
      );
    }

    // Two choices side by side (user, 2026-12-20): I'm Present (selfie and
    // location, as before) and On Leave (asks once, no selfie).
    return Row(
      children: [
        Expanded(
          child: _choice(
            key: const Key('mark-present'),
            label: _caps(tr("I'm Present")),
            hint: tr('Selfie and location'),
            icon: Icons.camera_front_rounded,
            busy: _saving != null && _saving!.needsSelfie,
            dark: true,
            onTap: _pickPresent,
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: _choice(
            key: const Key('mark-leave'),
            label: _caps(tr('On Leave')),
            hint: tr('Not working today'),
            icon: Icons.event_busy_rounded,
            busy: _saving == AttendanceStatus.leave,
            dark: false,
            onTap: _markLeave,
          ),
        ),
      ],
    );
  }

  /// One of the two big choices: a round icon on top, the name, a short line.
  /// Dark = navy with a gold circle; light = white with a gold-tinted circle.
  Widget _choice({
    required Key key,
    required String label,
    required String hint,
    required IconData icon,
    required bool busy,
    required bool dark,
    required VoidCallback onTap,
  }) {
    final radius = BorderRadius.circular(20);
    final fg = dark ? Colors.white : kNavy;
    return Pressable(
      enabled: _saving == null,
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: radius,
          color: dark ? null : Colors.white,
          gradient: dark
              ? const LinearGradient(
                  colors: [Color(0xFF2A4470), kNavy],
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                )
              : null,
          border: dark ? null : Border.all(color: kGold.withValues(alpha: 0.45), width: 1.4),
          boxShadow: [
            BoxShadow(
              color: kNavy.withValues(alpha: dark ? 0.26 : 0.06),
              blurRadius: dark ? 16 : 10,
              offset: const Offset(0, 6),
            ),
          ],
        ),
        child: Material(
          color: Colors.transparent,
          borderRadius: radius,
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            key: key,
            onTap: _saving != null ? null : onTap,
            splashColor: (dark ? Colors.white : kGold).withValues(alpha: 0.12),
            highlightColor: (dark ? Colors.white : kGold).withValues(alpha: 0.06),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 14, 12, 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(
                      color: dark ? kGold : kGold.withValues(alpha: 0.16),
                      shape: BoxShape.circle,
                    ),
                    child: Swap(
                      alignment: Alignment.center,
                      child: busy
                          ? Padding(
                              key: const ValueKey('busy'),
                              padding: const EdgeInsets.all(13),
                              child: CircularProgressIndicator(
                                strokeWidth: 2.2,
                                color: dark ? Colors.white : const Color(0xFFA9831F),
                              ),
                            )
                          : Icon(
                              icon,
                              key: const ValueKey('icon'),
                              size: 23,
                              color: dark ? Colors.white : const Color(0xFFA9831F),
                            ),
                    ),
                  ),
                  const SizedBox(height: 12),
                  FittedBox(
                    fit: BoxFit.scaleDown,
                    alignment: Alignment.centerLeft,
                    child: Text(
                      label,
                      maxLines: 1,
                      style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: fg),
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    hint,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 12, color: dark ? Colors.white.withValues(alpha: 0.78) : _muted),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// The icon and colour for each status.
({IconData icon, Color color}) statusLook(AttendanceStatus s) => switch (s) {
  AttendanceStatus.present => (icon: Icons.check_circle_rounded, color: const Color(0xFF2E7D32)),
  AttendanceStatus.onTrip => (icon: Icons.local_shipping_rounded, color: const Color(0xFF1565C0)),
  AttendanceStatus.onHalt => (icon: Icons.pause_circle_rounded, color: const Color(0xFFB26A00)),
  AttendanceStatus.onWorkshop => (icon: Icons.build_circle_rounded, color: const Color(0xFF6A1B9A)),
  AttendanceStatus.onLeave ||
  AttendanceStatus.leave => (icon: Icons.beach_access_rounded, color: const Color(0xFFA8841F)),
  AttendanceStatus.absent => (icon: Icons.cancel_rounded, color: const Color(0xFFC62828)),
  AttendanceStatus.notMarked => (icon: Icons.schedule_rounded, color: _muted),
};

/// Opens the phone's front camera for a selfie; null if the driver backs out.
/// The photo is shrunk to keep it small.
Future<String?> takeFrontCameraPhoto() async {
  final shot = await ImagePicker().pickImage(
    source: ImageSource.camera,
    preferredCameraDevice: CameraDevice.front,
    maxWidth: 1080,
    imageQuality: 75,
  );
  return shot?.path;
}

/// Why the location couldn't be read, in words for the driver.
class LocationProblem implements Exception {
  const LocationProblem(this.message);
  final String message;
}

/// Reads where the phone is now, asking for permission the first time.
Future<MarkLocation> currentLocation() async {
  if (!await Geolocator.isLocationServiceEnabled()) {
    throw LocationProblem(tr('Turn on Location on your phone to mark attendance.'));
  }
  var permission = await Geolocator.checkPermission();
  if (permission == LocationPermission.denied) {
    permission = await Geolocator.requestPermission();
  }
  if (permission == LocationPermission.denied) {
    throw LocationProblem(tr('Allow location access to mark attendance.'));
  }
  if (permission == LocationPermission.deniedForever) {
    throw LocationProblem(tr('Location access is off for Canaan Captain. Turn it on in Settings > Apps.'));
  }
  Position p;
  try {
    p = await Geolocator.getCurrentPosition(
      locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, timeLimit: Duration(seconds: 20)),
    );
  } catch (_) {
    // Google's "Location Accuracy" prompt was turned down, or Google's
    // location service failed: read the phone's own GPS instead.
    try {
      p = await Geolocator.getCurrentPosition(
        locationSettings: AndroidSettings(
          accuracy: LocationAccuracy.high,
          forceLocationManager: true,
          timeLimit: const Duration(seconds: 25),
        ),
      );
    } catch (_) {
      throw LocationProblem(tr("Couldn't find your location. Step outside or near a window and try again."));
    }
  }
  return MarkLocation(p.latitude, p.longitude, accuracyMeters: p.accuracy);
}

/// 14-12-2026, the ERP's date format.
String formatDay(DateTime d) => '${d.day.toString().padLeft(2, '0')}-${d.month.toString().padLeft(2, '0')}-${d.year}';

/// "Mon, 14 Dec" (in Tamil: "திங்கள், 14 டிச.").
String longDay(DateTime d) => '${weekdayShort(d.weekday)}, ${d.day} ${monthShort(d.month)}';

/// "08:05" → "8:05 AM".
String formatTime(String hhmm) {
  final parts = hhmm.split(':');
  final h = int.tryParse(parts.first) ?? 0;
  final m = parts.length > 1 ? parts[1] : '00';
  return '${h % 12 == 0 ? 12 : h % 12}:$m ${h < 12 ? 'AM' : 'PM'}';
}

/// A small, still map (the same OpenStreetMap tiles as the ERP website's
/// Leaflet maps) with a pin where the driver marked.
class MarkMap extends StatelessWidget {
  const MarkMap({super.key, required this.latitude, required this.longitude});

  final double latitude;
  final double longitude;

  @override
  Widget build(BuildContext context) {
    final spot = LatLng(latitude, longitude);
    return Stack(
      children: [
        FlutterMap(
          options: MapOptions(
            initialCenter: spot,
            initialZoom: 15,
            interactionOptions: const InteractionOptions(flags: InteractiveFlag.none),
          ),
          children: [
            TileLayer(
              urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
              userAgentPackageName: 'com.canaan.captain',
              maxZoom: 19,
            ),
            MarkerLayer(
              markers: [
                Marker(
                  point: spot,
                  width: 34,
                  height: 34,
                  alignment: Alignment.topCenter,
                  child: const Icon(Icons.location_on_rounded, size: 34, color: Color(0xFFC62828)),
                ),
              ],
            ),
          ],
        ),
        // OpenStreetMap asks for this credit on every map.
        Positioned(
          right: 0,
          bottom: 0,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
            color: Colors.white.withValues(alpha: 0.8),
            child: const Text('© OpenStreetMap', style: TextStyle(fontSize: 8, color: Color(0xFF5B6475))),
          ),
        ),
      ],
    );
  }
}
