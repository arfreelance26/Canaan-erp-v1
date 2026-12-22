import 'dart:io';

import 'package:captain/trips/expenses_service.dart';
import 'package:captain/trips/odometer_store.dart';
import 'package:captain/trips/start_trip_page.dart';
import 'package:captain/trips/trip_card.dart';
import 'package:captain/trips/trip_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _Trips implements TripService {
  _Trips({this.startFrom, this.failWith});

  final DateTime? startFrom;
  final String? failWith;
  String status = 'Assigned';
  int? kmLow;
  int? kmHigh;
  int? kmShort;
  int? lastKm;
  String? lastTrip;
  int? officeAdvance;
  int? expectedKm;
  final advances = <int?>[];
  final endAdvances = <int?>[];
  final started = <String>[];
  final sent = <(int?, String?)>[];
  final completed = <(int?, String?, String)>[];

  @override
  Future<CurrentTrip> currentTrip() async => CurrentTrip(
    trip: DriverTrip(
      tripId: 'TRP-2926',
      status: status,
      origin: 'TUTICORIN',
      destination: 'KOOTAMPULI',
      truck: 'TN69AP3350',
      scheduledDate: DateTime(2026, 12, 14),
      startFrom: status == 'Assigned' ? startFrom : null,
      kmLow: kmLow,
      kmHigh: kmHigh,
      kmShort: kmShort,
      lastKm: lastKm,
      lastTrip: lastTrip,
      officeAdvance: status == 'Assigned' ? officeAdvance : null,
      startAdvance: status == 'Started' && advances.isNotEmpty ? advances.last : null,
      startKm: status == 'Started' && sent.isNotEmpty ? sent.last.$1 : null,
      expectedKm: status == 'Started' ? expectedKm : null,
    ),
  );

  @override
  Future<DriverTrip> startTrip(String tripId, {int? km, String? photoPath, int? receivedAdvance}) async {
    started.add(tripId);
    sent.add((km, photoPath));
    advances.add(receivedAdvance);
    if (failWith != null) throw TripProblem(failWith!);
    status = 'Started';
    return (await currentTrip()).trip!;
  }

  @override
  Future<DriverTrip> completeTrip(
    String tripId, {
    int? km,
    String? photoPath,
    required String sheetPath,
    int? receivedAdvance,
  }) async {
    completed.add((km, photoPath, sheetPath));
    endAdvances.add(receivedAdvance);
    status = 'Completed';
    return (await currentTrip()).trip!;
  }

  @override
  Future<TripsPage> trips({int offset = 0}) async => const TripsPage();

  @override
  Future<DriverTrip> trip(String tripId) => throw UnimplementedError();
}

Future<void> _pump(WidgetTester tester, TripService s, OdometerStore store, {Future<String?> Function()? photo}) async {
  tester.view.physicalSize = const Size(1080, 2600);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: TripCard(
            service: s,
            odometer: store,
            expenses: DemoExpensesService(),
            today: DateTime(2026, 12, 13),
            takePhoto: photo,
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

/// Types [digits] into a number box with our keypad (clearing it first), then
/// closes the keypad (NEXT / DONE) so START is back.
Future<void> _type(WidgetTester tester, String box, String digits) async {
  final f = find.byKey(Key(box));
  if (f.evaluate().isEmpty) {
    await tester.drag(find.byType(ListView), const Offset(0, 2000)); // scrolled away: back to the top
    await tester.pumpAndSettle();
  }
  await tester.ensureVisible(f);
  await tester.pumpAndSettle();
  await tester.tap(f);
  await tester.pumpAndSettle();
  for (var i = 0; i < 8; i++) {
    await tester.tap(find.byKey(const Key('fkey-⌫')));
    await tester.pump();
  }
  for (final d in digits.split('')) {
    await tester.tap(find.byKey(Key('fkey-$d')));
    await tester.pump();
  }
  while (find.byKey(const Key('fuel-keypad')).evaluate().isNotEmpty) {
    await tester.tap(find.byKey(const Key('fkey-next')));
    await tester.pumpAndSettle();
  }
}

/// Opens Complete Trip; [advance] is typed in the confirm box (null: left empty).
Future<void> _openComplete(WidgetTester tester, {String? advance = '1500'}) async {
  await tester.tap(find.byKey(const Key('complete-trip')));
  await tester.pumpAndSettle();
  if (advance != null) await _type(tester, 'received-advance', advance);
}

/// Opens Start Trip; [advance] is typed in Received Advance (null: left empty).
Future<void> _openStart(WidgetTester tester, {String? advance = '1500'}) async {
  await tester.tap(find.byKey(const Key('start-trip')));
  await tester.pumpAndSettle();
  expect(find.byType(StartTripPage), findsOneWidget);
  if (advance != null) await _type(tester, 'received-advance', advance);
}

void main() {
  test('typed readings are checked', () {
    expect(parseOdometer(''), isNull);
    expect(parseOdometer(' 125430 '), 125430);
    expect(() => parseOdometer('0'), throwsFormatException);
    expect(() => parseOdometer('12345678'), throwsFormatException);
  });

  test('the file store copies the photo and keeps the list across restarts', () async {
    final base = await Directory.systemTemp.createTemp('odo');
    addTearDown(() => base.delete(recursive: true));
    final photo = File('${base.path}/shot.jpg')..writeAsBytesSync([1, 2, 3]);
    final store = FileOdometerStore(baseDir: () async => base);
    final r = await store.save(tripId: 'TRP-2926', kind: 'start', km: 125430, photoPath: photo.path);
    expect(File(r.photoPath!).existsSync(), isTrue);
    expect(r.photoPath, isNot(photo.path));
    final again = await FileOdometerStore(baseDir: () async => base).all();
    expect(again.single.km, 125430);
    expect(again.single.tripId, 'TRP-2926');
  });

  test('received advances are checked', () {
    expect(parseAdvance(''), isNull);
    expect(parseAdvance(' 0 '), 0);
    expect(parseAdvance('1500'), 1500);
    expect(() => parseAdvance('12.5'), throwsFormatException);
    expect(() => parseAdvance('1000000'), throwsFormatException);
  });

  testWidgets('Received Advance: needed (0 is fine), office amount shown, a different amount noted', (tester) async {
    final s = _Trips(startFrom: DateTime(2026, 12, 13))..officeAdvance = 1500;
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester, advance: null);
    // Above the odometer photo, with the office's amount under it.
    expect(
      tester.getTopLeft(find.byKey(const Key('received-advance'))).dy,
      lessThan(tester.getTopLeft(find.byKey(const Key('odometer-photo'))).dy),
    );
    expect(find.text('Your advance from the office: ₹1,500', findRichText: true), findsOneWidget);

    await _type(tester, 'odometer-km', '125430');
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text('Type the advance you received. Type 0 if you got nothing.'), findsOneWidget);
    expect(s.started, isEmpty);

    await _type(tester, 'received-advance', '1500');
    await tester.pump();
    expect(find.byKey(const Key('advance-differs')), findsNothing);
    await _type(tester, 'received-advance', '1200');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('advance-differs')), findsOneWidget); // noted, never blocks
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(s.started, ['TRP-2926']);
    expect(s.advances, [1200]);
  });

  testWidgets('our keypad: no phone keyboard, NEXT goes advance → km, DONE and Back close it', (tester) async {
    final s = _Trips(startFrom: DateTime(2026, 12, 13));
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester, advance: null);
    expect(find.byType(TextField), findsNothing);
    await tester.tap(find.byKey(const Key('received-advance')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('fuel-keypad')), findsOneWidget);
    expect(find.byKey(const Key('start-confirm')), findsNothing); // the keypad takes START's place
    expect(find.byKey(const Key('fkey-.')), findsNothing); // whole rupees and km only
    for (final d in ['1', '2', '0', '0']) {
      await tester.tap(find.byKey(Key('fkey-$d')));
      await tester.pump();
    }
    expect(find.text('1200'), findsOneWidget);
    await tester.tap(find.byKey(const Key('fkey-next')));
    await tester.pumpAndSettle();
    expect(find.text('DONE'), findsOneWidget); // now on the km box, the last one
    await tester.tap(find.byKey(const Key('fkey-5')));
    await tester.pump();
    expect(find.descendant(of: find.byKey(const Key('odometer-km')), matching: find.text('5')), findsOneWidget);
    // Back closes the keypad first, not the page.
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('fuel-keypad')), findsNothing);
    expect(find.byType(StartTripPage), findsOneWidget);
    expect(find.byKey(const Key('start-confirm')), findsOneWidget);
  });

  testWidgets('no office advance: just says to type 0 if nothing', (tester) async {
    final s = _Trips(startFrom: DateTime(2026, 12, 13));
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester, advance: '0');
    expect(find.text('Type 0 if you got nothing.'), findsOneWidget);
    await _type(tester, 'odometer-km', '125430');
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(s.advances, [0]);
  });

  testWidgets('Complete Trip: the advance is confirmed again; the start amount shown, a change noted', (tester) async {
    final s = _Trips(startFrom: DateTime(2026, 12, 13))..expectedKm = 383;
    await _pump(tester, s, MemoryOdometerStore(), photo: () async => 'C:/no/such/sheet.jpg');
    await _openStart(tester, advance: '1500');
    await _type(tester, 'odometer-km', '125430');
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();

    await _openComplete(tester, advance: null);
    expect(find.text('CONFIRM RECEIVED ADVANCE (₹)'), findsOneWidget);
    expect(
      tester.getTopLeft(find.byKey(const Key('received-advance'))).dy,
      lessThan(tester.getTopLeft(find.byKey(const Key('odometer-photo'))).dy),
    );
    expect(find.text('At the start you said: ₹1,500', findRichText: true), findsOneWidget);
    expect(find.text('Trip started at 1,25,430 km.', findRichText: true), findsOneWidget);
    expect(find.text('Total KM of the Journey: 383 km', findRichText: true), findsOneWidget);
    expect(find.text('Expected End Odometer: 1,25,813 km', findRichText: true), findsOneWidget);
    await _type(tester, 'odometer-km', '125500');
    await tester.ensureVisible(find.byKey(const Key('sheet-photo')));
    await tester.tap(find.byKey(const Key('sheet-photo')));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text('Type the advance you received. Type 0 if you got nothing.'), findsOneWidget);
    expect(s.completed, isEmpty);

    await _type(tester, 'received-advance', '1700'); // more given on the way
    await tester.drag(find.byType(ListView), const Offset(0, 2000)); // back to the top
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('advance-differs')), findsOneWidget);
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(s.endAdvances, [1700]);
  });

  testWidgets('nothing given: asks for a photo or a reading; typed reading starts it and is kept', (tester) async {
    final s = _Trips(startFrom: DateTime(2026, 12, 13));
    final store = MemoryOdometerStore();
    await _pump(tester, s, store);
    await _openStart(tester);
    expect(find.text('TUTICORIN → KOOTAMPULI'), findsOneWidget);

    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text('Take a photo of the odometer, or type the reading.'), findsOneWidget);
    expect(s.started, isEmpty);

    await _type(tester, 'odometer-km', '125430');
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(s.started, ['TRP-2926']);
    expect(store.items.single.km, 125430);
    expect(store.items.single.photoPath, isNull);
    expect(s.sent.single, (125430, null));
    // Back on the card: started, button gone.
    expect(find.byType(StartTripPage), findsNothing);
    expect(find.text('Started'), findsOneWidget);
    expect(find.byKey(const Key('start-trip')), findsNothing);
    // A Started trip has the next two buttons.
    expect(find.text('UPDATE EXPENSES'), findsOneWidget);
    expect(find.text('MARK AS TRIP COMPLETED'), findsOneWidget);
  });

  testWidgets('Mark as Trip Completed: end odometer plus a required Trip Sheet photo', (tester) async {
    final s = _Trips()..status = 'Started';
    final store = MemoryOdometerStore();
    var shots = 0;
    await _pump(tester, s, store, photo: () async => '/nowhere/shot${++shots}.jpg');
    await _openComplete(tester);
    expect(find.text('Complete Trip'), findsOneWidget);
    expect(find.text('TRIP SHEET PHOTO'), findsOneWidget);
    await tester.ensureVisible(find.byKey(const Key('start-confirm')));
    expect(find.text('COMPLETE TRIP'), findsOneWidget);

    // A typed reading alone is not enough: the Trip Sheet photo is needed.
    await _type(tester, 'odometer-km', '125500');
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text('Take a photo of the Trip Sheet.'), findsOneWidget);
    expect(s.completed, isEmpty);

    await tester.ensureVisible(find.byKey(const Key('sheet-photo')));
    await tester.tap(find.byKey(const Key('sheet-photo')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sheet-preview')), findsOneWidget);
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(s.completed.single, (125500, null, '/nowhere/shot1.jpg'));
    expect(store.items.single.kind, 'end');
    expect(find.byType(StartTripPage), findsNothing);
    expect(find.byKey(const Key('complete-trip')), findsNothing);
  });

  testWidgets('an Assigned trip has no Started buttons', (tester) async {
    await _pump(tester, _Trips(), MemoryOdometerStore());
    expect(find.byKey(const Key('update-expenses')), findsNothing);
    expect(find.byKey(const Key('complete-trip')), findsNothing);
  });

  testWidgets('a photo alone is enough', (tester) async {
    final s = _Trips();
    final store = MemoryOdometerStore();
    await _pump(tester, s, store, photo: () async => '/nowhere/odometer.jpg');
    await _openStart(tester);
    await tester.tap(find.byKey(const Key('odometer-photo')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('odometer-preview')), findsOneWidget);
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(s.started, ['TRP-2926']);
    expect(store.items.single.photoPath, '/nowhere/odometer.jpg');
    expect(s.sent.single, (null, '/nowhere/odometer.jpg'));
  });

  testWidgets("server says no: stays on the page with the reason; nothing kept", (tester) async {
    final s = _Trips(failWith: 'Finish TRP-1 first. Only one trip can be under way at a time.');
    final store = MemoryOdometerStore();
    await _pump(tester, s, store);
    await _openStart(tester);
    await _type(tester, 'odometer-km', '99');
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.byType(StartTripPage), findsOneWidget);
    expect(find.text('Finish TRP-1 first. Only one trip can be under way at a time.'), findsOneWidget);
    expect(store.items, isEmpty);
  });

  testWidgets('before the allowed day: a note instead of the button', (tester) async {
    await _pump(tester, _Trips(startFrom: DateTime(2026, 12, 20)), MemoryOdometerStore());
    expect(find.byKey(const Key('start-trip')), findsNothing);
    expect(find.text('You can start this trip from 20 Dec 2026'), findsOneWidget);
  });

  testWidgets('a reading below the truck\'s last one: red line, then "Is it correct?", no numbers shown', (
    tester,
  ) async {
    final s = _Trips()
      ..kmLow = 93049
      ..kmHigh = 95049;
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester);
    await _type(tester, 'odometer-km', '1');
    await tester.pump();
    expect(find.text("This is less than the truck's last reading. Look at the meter again."), findsOneWidget);

    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text('Is 1 km correct?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('km-change')));
    await tester.pumpAndSettle();
    expect(s.started, isEmpty);

    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('km-correct')));
    await tester.pumpAndSettle();
    expect(s.sent.single, (1, null));
  });

  testWidgets('too high (an extra digit) gets the same check; a normal reading goes straight through', (tester) async {
    final s = _Trips()
      ..kmLow = 93049
      ..kmHigh = 95049;
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester);
    await _type(tester, 'odometer-km', '930490');
    await tester.pump();
    expect(find.text('This looks too high. Check for an extra digit.'), findsOneWidget);
    await _type(tester, 'odometer-km', '93100');
    await tester.pump();
    expect(find.text('Take a photo, type the km shown on the meter, or both.'), findsOneWidget);
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('km-correct')), findsNothing);
    expect(s.sent.single, (93100, null));
  });

  testWidgets('Complete Trip: an end reading below the start is stopped', (tester) async {
    final s = _Trips()
      ..status = 'Started'
      ..kmLow = 125430
      ..kmHigh = 127430;
    await _pump(tester, s, MemoryOdometerStore(), photo: () async => '/nowhere/sheet.jpg');
    await _openComplete(tester);
    await _type(tester, 'odometer-km', '12543');
    await tester.pump();
    expect(find.text('This is less than the start reading. Look at the meter again.'), findsOneWidget);
    await tester.ensureVisible(find.byKey(const Key('sheet-photo')));
    await tester.tap(find.byKey(const Key('sheet-photo')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text("The end reading can't be less than the start reading. Look at the meter again."), findsOneWidget);
    expect(s.completed, isEmpty);
  });
  testWidgets('Complete Trip: far from the Expected KM asks "Is it correct?" without showing it', (tester) async {
    final s = _Trips()
      ..status = 'Started'
      ..kmLow = 100000
      ..kmShort = 100340
      ..kmHigh = 100460; // 400 km expected, ±15%
    await _pump(tester, s, MemoryOdometerStore(), photo: () async => '/nowhere/sheet.jpg');
    await _openComplete(tester);

    await _type(tester, 'odometer-km', '100100');
    await tester.pump();
    expect(find.text('This trip ran a lot less than expected. Check the meter.'), findsOneWidget);
    await _type(tester, 'odometer-km', '101200');
    await tester.pump();
    expect(find.text('This trip ran a lot more than expected. Check the meter.'), findsOneWidget);
    expect(find.textContaining('400'), findsNothing); // the expected km is never shown

    await tester.ensureVisible(find.byKey(const Key('sheet-photo')));
    await tester.tap(find.byKey(const Key('sheet-photo')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.text('Is 1,01,200 km correct?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('km-correct')));
    await tester.pumpAndSettle();
    expect(s.completed.single.$1, 101200); // no reason asked: the office checks it on the Trip Sheet
  });

  testWidgets('Complete Trip: within the Expected KM goes straight through', (tester) async {
    final s = _Trips()
      ..status = 'Started'
      ..kmLow = 100000
      ..kmShort = 100340
      ..kmHigh = 100460; // 400 km expected, ±15%
    await _pump(tester, s, MemoryOdometerStore(), photo: () async => '/nowhere/sheet.jpg');
    await _openComplete(tester);

    await _type(tester, 'odometer-km', '100410');
    await tester.pump();
    expect(find.text('Take a photo, type the km shown on the meter, or both.'), findsOneWidget);
    await tester.ensureVisible(find.byKey(const Key('sheet-photo')));
    await tester.tap(find.byKey(const Key('sheet-photo')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('start-confirm')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('km-correct')), findsNothing);
    expect(s.completed.single.$1, 100410);
  });

  testWidgets('Start Trip shows the last trip\'s End km, and the warning names it', (tester) async {
    final s = _Trips()
      ..kmLow = 125430
      ..kmHigh = 127430
      ..lastKm = 125430
      ..lastTrip = 'TRP-2914';
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester);
    expect(find.text('Last trip TRP-2914 ended at 1,25,430 km.'), findsOneWidget);
    await _type(tester, 'odometer-km', '12543');
    await tester.pump();
    expect(
      find.text("This is less than the last trip's End km (1,25,430 km). Look at the meter again."),
      findsOneWidget,
    );
    await _type(tester, 'odometer-km', '125500');
    await tester.pump();
    expect(find.text('Last trip TRP-2914 ended at 1,25,430 km.'), findsOneWidget);
    expect(find.text('Take a photo, type the km shown on the meter, or both.'), findsOneWidget);
  });

  testWidgets('no trip sheet yet: the truck\'s Our Fleet reading', (tester) async {
    final s = _Trips()
      ..lastKm = 93049
      ..kmLow = 93049;
    await _pump(tester, s, MemoryOdometerStore());
    await _openStart(tester);
    expect(find.text("Truck's last reading: 93,049 km."), findsOneWidget);
  });
}
