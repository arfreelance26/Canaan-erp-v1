import 'dart:convert';
import 'dart:typed_data';

import 'package:captain/documents/documents_service.dart';
import 'package:captain/documents/truck_documents_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

final _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);

class _Fake implements DocumentsService {
  @override
  Future<Uint8List?> myPhoto() async => null;

  _Fake(this.data);

  final TruckDocuments data;
  final opened = <String>[];

  @override
  Future<MyDocuments> myDocuments() async => const MyDocuments();

  @override
  Future<DocFile> file(DocKind kind) => truckFile(kind);

  @override
  Future<TruckDocuments> truckDocuments() async => data;

  @override
  Future<DocFile> truckFile(String key) async {
    opened.add(key);
    return DocFile(Uint8List.fromList(_png), 'image/png');
  }
}

Future<void> _pump(WidgetTester tester, DocumentsService s) async {
  tester.view.physicalSize = const Size(1080, 2600);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(home: TruckDocumentsPage(service: s)));
  await tester.pumpAndSettle();
}

void main() {
  test('the backend reply is read', () async {
    final s = BackendDocumentsService(
      token: 't',
      baseUrl: 'http://erp.test',
      client: MockClient((req) async {
        expect(req.url.path, '/driver-app/truck-documents');
        return http.Response(
          jsonEncode({
            'truck': 'TN69AP3350',
            'truck_id': 'CGI-T0002',
            'source': 'trip',
            'trip_id': 'TRP-2926',
            'documents': [
              {'key': 'rc', 'name': 'RC', 'number': null, 'uploaded': true, 'not_applicable': false},
              {
                'key': 'local_permit',
                'name': 'Local Permit',
                'number': null,
                'uploaded': false,
                'not_applicable': true,
              },
            ],
          }),
          200,
        );
      }),
    );
    final d = await s.truckDocuments();
    expect((d.truck, d.source, d.tripId), ('TN69AP3350', 'trip', 'TRP-2926'));
    expect(d.documents.first.uploaded, isTrue);
    expect(d.documents.last.notApplicable, isTrue);
  });

  testWidgets('shows the truck and its documents, nothing about expiry', (tester) async {
    final fake = _Fake(
      const TruckDocuments(
        truck: 'TN69AP3350',
        source: 'trip',
        tripId: 'TRP-2926',
        documents: [
          TruckDoc(key: 'rc', name: 'RC', uploaded: true),
          TruckDoc(key: 'road_tax', name: 'Road Tax', number: 'RT-1'),
          TruckDoc(key: 'local_permit', name: 'Local Permit', notApplicable: true),
        ],
      ),
    );
    await _pump(tester, fake);
    expect(find.text('TN69AP3350'), findsOneWidget);
    expect(find.text('On your trip TRP-2926'), findsOneWidget);
    expect(find.text('RT-1'), findsOneWidget);
    expect(find.text('Not uploaded'), findsOneWidget);
    expect(find.text('Not needed for this truck'), findsOneWidget);
    expect(find.textContaining(RegExp('expir|valid', caseSensitive: false)), findsNothing);

    await tester.tap(find.byKey(const Key('view-rc')));
    await tester.pumpAndSettle();
    expect(fake.opened, ['rc']);
    expect(find.byType(InteractiveViewer), findsOneWidget);
  });

  testWidgets('no truck: ask the office', (tester) async {
    await _pump(tester, _Fake(const TruckDocuments()));
    expect(find.text('No truck assigned to you yet. Ask the office.'), findsOneWidget);
  });
}
