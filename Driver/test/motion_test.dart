import 'package:captain/motion.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

double _scale(WidgetTester tester) => tester.widget<AnimatedScale>(find.byType(AnimatedScale)).scale;

void main() {
  testWidgets('Pressable: shrinks while held, springs back, lets go when the finger scrolls', (tester) async {
    var taps = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Center(
          child: Pressable(
            child: ElevatedButton(onPressed: () => taps++, child: const Text('Go')),
          ),
        ),
      ),
    );
    final g = await tester.startGesture(tester.getCenter(find.text('Go')));
    await tester.pump();
    expect(_scale(tester), 0.97);
    await g.up();
    await tester.pumpAndSettle();
    expect((_scale(tester), taps), (1.0, 1)); // the tap still went through

    final drag = await tester.startGesture(tester.getCenter(find.text('Go')));
    await tester.pump();
    await drag.moveBy(const Offset(0, 40)); // scrolling, not pressing
    await tester.pump();
    expect(_scale(tester), 1.0);
    await drag.up();
  });

  testWidgets('Reveal: tappable at once, fully shown when done, never plays twice', (tester) async {
    var taps = 0;
    Widget app() => MaterialApp(
      home: Center(
        child: Reveal(
          index: 3,
          child: TextButton(onPressed: () => taps++, child: const Text('Card')),
        ),
      ),
    );
    await tester.pumpWidget(app());
    await tester.tap(find.text('Card'));
    expect(taps, 1); // no waiting for the animation
    await tester.pumpAndSettle();
    final fade = tester.widget<FadeTransition>(
      find.ancestor(of: find.text('Card'), matching: find.byType(FadeTransition)).first,
    );
    expect(fade.opacity.value, 1.0);
    await tester.pumpWidget(app()); // a rebuild keeps it as it is
    expect(tester.hasRunningAnimations, isFalse);
  });

  testWidgets('pages slide in from the right with the app theme', (tester) async {
    final nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: nav,
        theme: ThemeData(
          pageTransitionsTheme: const PageTransitionsTheme(
            builders: {TargetPlatform.android: SlidePageTransitionsBuilder()},
          ),
        ),
        home: const Scaffold(body: Text('One')),
      ),
    );
    nav.currentState!.push(MaterialPageRoute<void>(builder: (_) => const Scaffold(body: Text('Two'))));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 60));
    final x = tester.getTopLeft(find.text('Two')).dx;
    expect(x, greaterThan(0)); // still on its way in from the right
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.text('Two')).dx, 0);
    expect(Motion.page, const Duration(milliseconds: 340));
  });
}
