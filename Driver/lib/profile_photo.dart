import 'dart:typed_data';

import 'package:flutter/material.dart';

import 'motion.dart';
import 'theme.dart';

/// The driver's photo in a circle: the photo from Our Drivers once it has
/// loaded, else a drawn person (the user's placeholder, 2026-12-15).
class ProfilePhoto extends StatelessWidget {
  const ProfilePhoto({super.key, required this.photo, required this.size});

  /// The photo's bytes, null when none is uploaded (or it couldn't load).
  final Future<Uint8List?> photo;
  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox.square(
      dimension: size,
      child: ClipOval(
        child: FutureBuilder<Uint8List?>(
          future: photo,
          builder: (context, snap) {
            final bytes = snap.data;
            // The real photo fades in over the drawn face when it arrives.
            return AnimatedSwitcher(
              duration: Motion.medium,
              layoutBuilder: (current, previous) => Stack(fit: StackFit.expand, children: [...previous, ?current]),
              child: bytes == null || bytes.isEmpty
                  ? const _Placeholder(key: ValueKey('placeholder'))
                  : Image.memory(
                      bytes,
                      key: const Key('driver-photo'),
                      fit: BoxFit.cover,
                      gaplessPlayback: true,
                      errorBuilder: (_, _, _) => const _Placeholder(),
                    ),
            );
          },
        ),
      ),
    );
  }
}

class _Placeholder extends StatelessWidget {
  const _Placeholder({super.key});

  @override
  Widget build(BuildContext context) =>
      CustomPaint(key: const Key('photo-placeholder'), painter: _PersonPainter(), size: Size.infinite);
}

/// A simple line drawing: grey circle, a man with dark hair and a white
/// collared shirt, sketched in navy.
class _PersonPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final s = size.shortestSide;
    Offset p(double x, double y) => Offset(x * s, y * s);
    final line = Paint()
      ..color = kNavy
      ..style = PaintingStyle.stroke
      ..strokeWidth = s * 0.022
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final white = Paint()..color = Colors.white;

    canvas.drawRect(Offset.zero & Size(s, s), Paint()..color = const Color(0xFFE6E9EF));

    // Shirt: rounded shoulders running off the bottom of the circle.
    final shirt = Path()
      ..moveTo(s * 0.14, s * 1.02)
      ..cubicTo(s * 0.15, s * 0.82, s * 0.26, s * 0.75, s * 0.42, s * 0.72)
      ..lineTo(s * 0.58, s * 0.72)
      ..cubicTo(s * 0.74, s * 0.75, s * 0.85, s * 0.82, s * 0.86, s * 1.02)
      ..close();
    canvas.drawPath(shirt, white);
    canvas.drawPath(shirt, line);

    // Neck: filled white, outlined on its two sides only.
    canvas.drawRect(Rect.fromLTRB(s * 0.44, s * 0.62, s * 0.56, s * 0.74), white);
    canvas.drawLine(p(0.44, 0.62), p(0.44, 0.72), line);
    canvas.drawLine(p(0.56, 0.62), p(0.56, 0.72), line);

    // Collar: two flaps meeting at the button line, and the placket.
    final collar = Path()
      ..moveTo(s * 0.41, s * 0.72)
      ..lineTo(s * 0.5, s * 0.82)
      ..lineTo(s * 0.59, s * 0.72);
    canvas.drawPath(collar, line);
    canvas.drawLine(p(0.5, 0.82), p(0.5, 1.0), line);
    canvas.drawCircle(p(0.5, 0.9), s * 0.012, Paint()..color = kNavy);

    // Face.
    final face = Rect.fromCenter(center: p(0.5, 0.47), width: s * 0.32, height: s * 0.38);
    canvas.drawOval(face, white);
    canvas.drawOval(face, line);

    // Hair: a cap of dark hair with a side fringe.
    final hair = Path()
      ..moveTo(s * 0.335, s * 0.47)
      ..cubicTo(s * 0.31, s * 0.31, s * 0.4, s * 0.235, s * 0.52, s * 0.24)
      ..cubicTo(s * 0.64, s * 0.245, s * 0.7, s * 0.32, s * 0.665, s * 0.46)
      ..cubicTo(s * 0.64, s * 0.38, s * 0.6, s * 0.35, s * 0.55, s * 0.345)
      ..cubicTo(s * 0.48, s * 0.37, s * 0.42, s * 0.36, s * 0.39, s * 0.34)
      ..cubicTo(s * 0.37, s * 0.38, s * 0.35, s * 0.42, s * 0.335, s * 0.47)
      ..close();
    canvas.drawPath(hair, Paint()..color = kNavy);

    // Eyes and a small smile.
    final dot = Paint()..color = kNavy;
    canvas.drawCircle(p(0.44, 0.49), s * 0.016, dot);
    canvas.drawCircle(p(0.56, 0.49), s * 0.016, dot);
    canvas.drawArc(
      Rect.fromCenter(center: p(0.5, 0.55), width: s * 0.08, height: s * 0.05),
      0.3,
      2.5,
      false,
      line..strokeWidth = s * 0.016,
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
