import 'package:flutter/material.dart';

/// The pill's colour (user's pick, 2026-12-15).
const _charcoal = Color(0xFF1F2328);

/// A short message in a charcoal pill that slides up from the bottom, stays
/// about 3 seconds, then fades away. Shown above every page, so it
/// survives the page closing (e.g. Start Trip popping back to the dashboard).
///
/// Pass the [OverlayState] (Overlay.of(context, rootOverlay: true)) when the
/// page is about to close; one animation runs the whole show, so no timers.
OverlayEntry? _showing;
AnimationController? _showingController;

/// The same pill for something that went wrong (red mark).
void showProblemPill(OverlayState overlay, String message) =>
    showPill(overlay, message, icon: Icons.error_rounded, iconColor: const Color(0xFFF97066));

void showPill(
  OverlayState overlay,
  String message, {
  IconData icon = Icons.check_circle_rounded,
  Color iconColor = const Color(0xFF34C38F),
}) {
  late OverlayEntry entry;
  final controller = AnimationController(vsync: overlay, duration: const Duration(milliseconds: 3400));
  // Slides up and fades in, holds, then fades away where it is (no slide down).
  final rise = TweenSequence<double>([
    TweenSequenceItem(tween: Tween(begin: 0.0, end: 1.0).chain(CurveTween(curve: Curves.easeOutCubic)), weight: 10),
    TweenSequenceItem(tween: ConstantTween(1.0), weight: 90),
  ]).animate(controller);
  final opacity = TweenSequence<double>([
    TweenSequenceItem(tween: Tween(begin: 0.0, end: 1.0).chain(CurveTween(curve: Curves.easeOut)), weight: 10),
    TweenSequenceItem(tween: ConstantTween(1.0), weight: 74),
    TweenSequenceItem(tween: Tween(begin: 1.0, end: 0.0).chain(CurveTween(curve: Curves.easeIn)), weight: 16),
  ]).animate(controller);

  entry = OverlayEntry(
    builder: (context) {
      final bottom = MediaQuery.of(context).padding.bottom;
      return Positioned(
        left: 24,
        right: 24,
        bottom: bottom + 96, // clear of the bottom tab bar
        child: IgnorePointer(
          child: AnimatedBuilder(
            animation: controller,
            builder: (context, child) => Opacity(
              opacity: opacity.value.clamp(0.0, 1.0),
              child: Transform.translate(offset: Offset(0, (1 - rise.value) * (96 + bottom + 60)), child: child),
            ),
            child: Center(
              child: Material(
                color: _charcoal,
                elevation: 6,
                shadowColor: Colors.black38,
                shape: const StadiumBorder(),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 20, 12),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(icon, color: iconColor, size: 22),
                      const SizedBox(width: 10),
                      Flexible(
                        child: Text(
                          message,
                          style: const TextStyle(color: Colors.white, fontSize: 14.5, fontWeight: FontWeight.w600),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
  void close() {
    if (_showing == entry) {
      _showing = null;
      _showingController = null;
    }
    entry.remove();
    controller.dispose();
  }

  controller.addStatusListener((s) {
    if (s == AnimationStatus.completed) close();
  });
  // One pill at a time: a new message replaces the one on screen.
  final old = _showingController;
  if (old != null) old.value = 1.0; // finishes it, which removes it
  _showing = entry;
  _showingController = controller;
  overlay.insert(entry);
  controller.forward();
}
