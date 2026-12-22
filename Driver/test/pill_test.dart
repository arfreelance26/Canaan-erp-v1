import 'package:captain/pill.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('the pill slides up, stays, then fades away by itself', (tester) async {
    late BuildContext ctx;
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (c) {
            ctx = c;
            return const Scaffold();
          },
        ),
      ),
    );
    showPill(Overlay.of(ctx, rootOverlay: true), 'TRP-2926 started. Safe journey!');
    await tester.pump();
    final low = tester.getTopLeft(find.text('TRP-2926 started. Safe journey!')).dy;
    await tester.pump(const Duration(milliseconds: 600));
    final up = tester.getTopLeft(find.text('TRP-2926 started. Safe journey!')).dy;
    expect(up, lessThan(low)); // it moved up
    await tester.pump(const Duration(seconds: 2));
    expect(find.text('TRP-2926 started. Safe journey!'), findsOneWidget); // still there
    // Leaving: it fades where it is, it doesn't slide down.
    await tester.pump(const Duration(milliseconds: 450));
    final leaving = find.text('TRP-2926 started. Safe journey!');
    expect(tester.getTopLeft(leaving).dy, up);
    final fade = tester.widget<Opacity>(find.ancestor(of: leaving, matching: find.byType(Opacity)).first);
    expect(fade.opacity, lessThan(1.0));
    await tester.pumpAndSettle();
    expect(find.text('TRP-2926 started. Safe journey!'), findsNothing); // gone
  });
}
