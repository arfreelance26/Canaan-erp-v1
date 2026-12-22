import 'dart:math' as math;

import 'package:flutter/gestures.dart' show kTouchSlop;
import 'package:flutter/material.dart';

/// The app's motion (user, 2026-12-20): one set of timings and curves, so every
/// screen moves the same way. Rules that keep it fast:
///  * nothing waits for an animation - taps work at once, mid-animation too;
///  * only move, fade or scale (cheap for the GPU), never re-lay out big pages
///    every frame;
///  * short: 120-320 ms, decelerating, so it feels quick, not floaty.
abstract final class Motion {
  /// A finger going down: a press shows at once.
  static const press = Duration(milliseconds: 90);

  /// Small things: a hint line, a switch between two states.
  static const quick = Duration(milliseconds: 200);

  /// Cards coming in, a box growing.
  static const medium = Duration(milliseconds: 280);

  /// A page sliding in.
  static const page = Duration(milliseconds: 340);

  /// Fast start, long soft landing (Material's "emphasized decelerate").
  static const Curve curve = Cubic(0.05, 0.7, 0.1, 1.0);

  /// For things that should settle with a tiny bounce (a press let go).
  static const Curve spring = Cubic(0.34, 1.45, 0.64, 1.0);

  /// Leaving: eases away.
  static const Curve exit = Cubic(0.3, 0.0, 0.8, 0.15);
}

/// Every page opens by sliding in from the right over the old one, which moves
/// a little left and dims (like One UI / iOS); back runs it in reverse. Only a
/// move and a see-through scrim: no blur, no re-layout.
class SlidePageTransitionsBuilder extends PageTransitionsBuilder {
  const SlidePageTransitionsBuilder();

  @override
  Duration get transitionDuration => Motion.page;

  @override
  Duration get reverseTransitionDuration => const Duration(milliseconds: 280);

  @override
  Widget buildTransitions<T>(
    PageRoute<T> route,
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
    Widget child,
  ) {
    // A finger dragging the page back follows the finger exactly.
    final linear = route.popGestureInProgress;
    final incoming = linear
        ? animation
        : CurvedAnimation(parent: animation, curve: Motion.curve, reverseCurve: Motion.curve.flipped);
    final outgoing = linear
        ? secondaryAnimation
        : CurvedAnimation(parent: secondaryAnimation, curve: Motion.curve, reverseCurve: Motion.curve.flipped);
    return SlideTransition(
      position: Tween(begin: const Offset(1, 0), end: Offset.zero).animate(incoming),
      child: SlideTransition(
        position: Tween(begin: Offset.zero, end: const Offset(-0.22, 0)).animate(outgoing),
        child: Stack(
          fit: StackFit.passthrough,
          children: [
            // The new page's left edge casts a soft shadow on the old one.
            DecoratedBox(
              decoration: const BoxDecoration(
                boxShadow: [BoxShadow(color: Color(0x1A1F3354), blurRadius: 18, offset: Offset(-4, 0))],
              ),
              child: child,
            ),
            IgnorePointer(
              child: FadeTransition(
                opacity: outgoing,
                child: const ColoredBox(color: Color(0x141F3354), child: SizedBox.expand()),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Shrinks a little while a finger is on it and springs back when let go, so
/// every card and button answers the touch at once. Never blocks the tap
/// (it only listens), and lets go as soon as the finger starts to scroll.
class Pressable extends StatefulWidget {
  const Pressable({super.key, required this.child, this.scale = 0.97, this.enabled = true});

  final Widget child;

  /// How small it gets while held: 0.97 for cards, 0.94 for small buttons.
  final double scale;
  final bool enabled;

  @override
  State<Pressable> createState() => _PressableState();
}

class _PressableState extends State<Pressable> {
  bool _down = false;
  Offset? _start;

  void _set(bool down) {
    if (_down != down && mounted) setState(() => _down = down);
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.enabled) return widget.child;
    return Listener(
      behavior: HitTestBehavior.translucent,
      onPointerDown: (e) {
        _start = e.position;
        _set(true);
      },
      onPointerMove: (e) {
        if (_down && _start != null && (e.position - _start!).distance > kTouchSlop) _set(false);
      },
      onPointerUp: (_) => _set(false),
      onPointerCancel: (_) => _set(false),
      child: AnimatedScale(
        scale: _down ? widget.scale : 1,
        duration: _down ? Motion.press : const Duration(milliseconds: 320),
        curve: _down ? Curves.easeOut : Motion.spring,
        child: widget.child,
      ),
    );
  }
}

/// Comes in once, the first time it is built: fades in and rises a few pixels.
/// [index] staggers a list (each one a moment after the one above, the first
/// eight only, so a long list never waits). Already tappable while it moves.
class Reveal extends StatefulWidget {
  const Reveal({super.key, required this.child, this.index = 0, this.offset = 18, this.scale = 1});

  final Widget child;
  final int index;

  /// Pixels it rises from.
  final double offset;

  /// Starting scale (1 = no grow), e.g. 0.96 for a pop.
  final double scale;

  @override
  State<Reveal> createState() => _RevealState();
}

class _RevealState extends State<Reveal> with SingleTickerProviderStateMixin {
  static const _step = 45; // ms between one item and the next
  late final int _delay = math.min(widget.index, 8) * _step;
  late final AnimationController _c = AnimationController(
    vsync: this,
    duration: Duration(milliseconds: Motion.medium.inMilliseconds + _delay),
  )..forward();
  late final Animation<double> _a = CurvedAnimation(
    parent: _c,
    curve: Interval(_delay / (Motion.medium.inMilliseconds + _delay), 1, curve: Motion.curve),
  );

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return FadeTransition(
      opacity: _a,
      child: AnimatedBuilder(
        animation: _a,
        builder: (_, child) {
          final t = _a.value;
          return Transform(
            alignment: Alignment.topCenter,
            transform: Matrix4.translationValues(0, (1 - t) * widget.offset, 0)
              ..scaleByDouble(widget.scale + (1 - widget.scale) * t, widget.scale + (1 - widget.scale) * t, 1, 1),
            child: child,
          );
        },
        child: widget.child,
      ),
    );
  }
}

/// A cross-fade between two states (loading → loaded, Sent → Added), the new
/// one growing in from 96%. Give each state its own key.
class Swap extends StatelessWidget {
  const Swap({super.key, required this.child, this.duration = Motion.quick, this.alignment = Alignment.topCenter});

  final Widget child;
  final Duration duration;
  final Alignment alignment;

  @override
  Widget build(BuildContext context) {
    return AnimatedSwitcher(
      duration: duration,
      reverseDuration: const Duration(milliseconds: 120),
      switchInCurve: Motion.curve,
      switchOutCurve: Curves.easeIn,
      layoutBuilder: (current, previous) => Stack(alignment: alignment, children: [...previous, ?current]),
      transitionBuilder: (child, a) => FadeTransition(
        opacity: a,
        child: ScaleTransition(scale: Tween(begin: 0.96, end: 1.0).animate(a), child: child),
      ),
      child: child,
    );
  }
}

/// Grows or shrinks smoothly when what's inside changes size (a hint line
/// appearing, an error, a photo), instead of jumping.
class SmoothSize extends StatelessWidget {
  const SmoothSize({super.key, required this.child, this.alignment = Alignment.topCenter});

  final Widget child;
  final Alignment alignment;

  @override
  Widget build(BuildContext context) =>
      AnimatedSize(duration: Motion.medium, curve: Motion.curve, alignment: alignment, child: child);
}

/// Pops in once when first built: from 80% with a tiny bounce. For icons that
/// just became selected or a tick that just appeared.
class PopIn extends StatelessWidget {
  const PopIn({super.key, required this.child, this.from = 0.8});

  final Widget child;
  final double from;

  @override
  Widget build(BuildContext context) => TweenAnimationBuilder<double>(
    tween: Tween(begin: from, end: 1),
    duration: const Duration(milliseconds: 360),
    curve: Motion.spring,
    builder: (_, s, child) => Transform.scale(scale: s, child: child),
    child: child,
  );
}

/// A number that counts up to its value the first time, and slides between
/// values after (₹ totals). [format] draws it.
class CountUp extends StatelessWidget {
  const CountUp({super.key, required this.value, required this.format, this.style, this.textKey});

  /// Put on the Text itself (tests read it).
  final Key? textKey;
  final double value;
  final String Function(double) format;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => TweenAnimationBuilder<double>(
    tween: Tween(begin: 0, end: value),
    duration: const Duration(milliseconds: 650),
    curve: Motion.curve,
    builder: (_, v, _) => Text(format(v), key: textKey, style: style),
  );
}

/// Keeps a tab's page alive when it scrolls out of the tab bar's PageView, so
/// coming back is instant: no rebuild, no spinner, same scroll position.
class KeepAlivePage extends StatefulWidget {
  const KeepAlivePage({super.key, required this.child});

  final Widget child;

  @override
  State<KeepAlivePage> createState() => _KeepAlivePageState();
}

class _KeepAlivePageState extends State<KeepAlivePage> with AutomaticKeepAliveClientMixin {
  @override
  bool get wantKeepAlive => true;

  @override
  Widget build(BuildContext context) {
    super.build(context);
    return widget.child;
  }
}

/// A dialog that fades in and grows from 92% with a soft landing (the plain
/// one only fades). Same arguments as showDialog's common ones.
Future<T?> showAppDialog<T>({
  required BuildContext context,
  required WidgetBuilder builder,
  bool barrierDismissible = true,
}) {
  return showGeneralDialog<T>(
    context: context,
    barrierDismissible: barrierDismissible,
    barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
    barrierColor: const Color(0x591F3354),
    transitionDuration: Motion.medium,
    pageBuilder: (dialogContext, _, _) => SafeArea(child: Builder(builder: builder)),
    transitionBuilder: (_, anim, _, child) {
      final a = CurvedAnimation(parent: anim, curve: Motion.curve, reverseCurve: Curves.easeIn);
      return FadeTransition(
        opacity: a,
        child: ScaleTransition(scale: Tween(begin: 0.92, end: 1.0).animate(a), child: child),
      );
    },
  );
}

/// Bottom sheets rise a touch quicker and settle softly.
const sheetMotion = AnimationStyle(
  duration: Duration(milliseconds: 340),
  reverseDuration: Duration(milliseconds: 220),
  curve: Motion.curve,
);

/// Shakes sideways once (a wrong password, a missing field): call [shake].
class Shaker extends StatefulWidget {
  const Shaker({super.key, required this.child});

  final Widget child;

  @override
  State<Shaker> createState() => ShakerState();
}

class ShakerState extends State<Shaker> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 420));

  void shake() => _c.forward(from: 0);

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _c,
    builder: (_, child) {
      final t = _c.value;
      final dx = math.sin(t * math.pi * 6) * 10 * (1 - t); // three swings, dying out
      return Transform.translate(offset: Offset(dx, 0), child: child);
    },
    child: widget.child,
  );
}

/// Image.frameBuilder: a photo fades in once it's decoded, instead of popping.
Widget fadeInFrame(BuildContext context, Widget child, int? frame, bool wasSynchronouslyLoaded) {
  if (wasSynchronouslyLoaded) return child;
  return AnimatedOpacity(opacity: frame == null ? 0 : 1, duration: Motion.medium, curve: Curves.easeOut, child: child);
}
