import 'dart:typed_data';

import 'package:captain/profile_photo.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// A 1x1 transparent PNG.
final _png = Uint8List.fromList(const [
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, //
  21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, //
  73, 69, 78, 68, 174, 66, 96, 130,
]);

Future<void> _pump(WidgetTester tester, Future<Uint8List?> photo) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Center(child: ProfilePhoto(photo: photo, size: 48)),
    ),
  );
  await tester.pump();
}

void main() {
  testWidgets('no photo in Our Drivers: the drawn placeholder', (tester) async {
    await _pump(tester, Future.value(null));
    expect(find.byKey(const Key('photo-placeholder')), findsOneWidget);
    expect(find.byKey(const Key('driver-photo')), findsNothing);
  });

  testWidgets('a photo: shown in the circle', (tester) async {
    await _pump(tester, Future.value(_png));
    expect(find.byKey(const Key('driver-photo')), findsOneWidget);
  });
}
