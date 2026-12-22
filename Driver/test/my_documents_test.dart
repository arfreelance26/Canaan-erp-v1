import 'dart:convert';
import 'dart:typed_data';

import 'package:captain/documents/documents_service.dart';
import 'package:captain/documents/my_documents_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

// A 1x1 PNG.
final _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);

class _Fake implements DocumentsService {
  @override
  Future<Uint8List?> myPhoto() async => null;

  _Fake(this.docs);

  final MyDocuments docs;
  final opened = <String>[];

  @override
  Future<MyDocuments> myDocuments() async => docs;

  @override
  Future<DocFile> file(DocKind kind) async {
    opened.add(kind);
    return DocFile(Uint8List.fromList(_png), 'image/png');
  }

  @override
  Future<TruckDocuments> truckDocuments() async => const TruckDocuments();

  @override
  Future<DocFile> truckFile(String key) => file(key);
}

Future<void> _pump(WidgetTester tester, DocumentsService s) async {
  tester.view.physicalSize = const Size(1080, 2600);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(home: MyDocumentsPage(service: s)));
  await tester.pumpAndSettle();
}

void main() {
  test('licence status: valid, 30-day warning, today, expired', () {
    final today = DateTime(2026, 12, 14, 18, 30);
    expect(licenceStatus(DateTime(2027, 3, 1), today).text, 'Valid');
    expect(licenceStatus(DateTime(2027, 1, 13), today).text, 'Expires in 30 days');
    expect(licenceStatus(DateTime(2027, 1, 14), today).text, 'Valid');
    expect(licenceStatus(DateTime(2026, 12, 15), today).text, 'Expires tomorrow');
    expect(licenceStatus(DateTime(2026, 12, 14), today).text, 'Expires today');
    expect(licenceStatus(DateTime(2026, 12, 1), today).text, 'Expired');
    expect(licenceStatus(null, today).text, 'No expiry date');
  });

  test('Aadhaar is shown in groups of four', () {
    expect(aadhaarGroups('123456789012'), '1234 5678 9012');
    expect(aadhaarGroups('1234 5678 9012'), '1234 5678 9012');
    expect(aadhaarGroups('NA'), 'NA');
  });

  test('the backend reply is read, and the file comes with its type', () async {
    final s = BackendDocumentsService(
      token: 't',
      baseUrl: 'http://erp.test',
      client: MockClient((req) async {
        expect(req.headers['Authorization'], 'Bearer t');
        if (req.url.path == '/driver-app/my-documents') {
          return http.Response(
            jsonEncode({
              'licence_number': 'TN69 1',
              'licence_expiry': '2027-01-10',
              'licence_file': {'uploaded': true, 'file_name': 'l.pdf'},
              'aadhaar_number': '1234 5678 9012',
              'aadhaar_file': {'uploaded': false, 'file_name': null},
              'pan_number': null,
              'esi_number': null,
              'form_11': 'Yes',
              'agreement_signed': 'No',
            }),
            200,
          );
        }
        if (req.url.path == '/driver-app/my-documents/licence') {
          return http.Response.bytes(utf8.encode('%PDF-1.4'), 200, headers: {'content-type': 'application/pdf'});
        }
        return http.Response('{"detail":"No file uploaded yet. Ask the office to upload it in Our Drivers."}', 404);
      }),
    );
    final d = await s.myDocuments();
    expect(d.licenceExpiry, DateTime(2027, 1, 10));
    expect(d.licenceUploaded, isTrue);
    expect(d.aadhaarUploaded, isFalse);
    final f = await s.file('licence');
    expect(f.isPdf, isTrue);
    await expectLater(
      s.file('aadhaar'),
      throwsA(isA<DocumentsProblem>().having((e) => e.message, 'message', contains('Ask the office'))),
    );
  });

  testWidgets('shows the licence, full Aadhaar and other details; bank is never shown', (tester) async {
    await _pump(
      tester,
      _Fake(
        MyDocuments(
          licenceNumber: 'TN69 20180012345',
          licenceExpiry: DateTime.now().add(const Duration(days: 10)),
          licenceUploaded: true,
          aadhaarNumber: '1234 5678 9012',
          panNumber: 'ABCDE1234F',
          form11: 'Yes',
          agreementSigned: 'No',
        ),
      ),
    );
    expect(find.text('DRIVING LICENCE'), findsOneWidget);
    expect(find.text('TN69 20180012345'), findsOneWidget);
    expect(find.textContaining('Expires in'), findsOneWidget);
    expect(find.text('1234 5678 9012'), findsOneWidget);
    expect(find.text('ABCDE1234F'), findsOneWidget);
    expect(find.text('View Licence'), findsOneWidget);
    expect(find.text('Not uploaded yet'), findsOneWidget); // Aadhaar has no file
    expect(find.textContaining('Bank'), findsNothing);
  });

  testWidgets('View opens a picture full screen', (tester) async {
    final fake = _Fake(const MyDocuments(licenceNumber: 'X', licenceUploaded: true));
    await _pump(tester, fake);
    await tester.tap(find.text('View Licence'));
    await tester.pumpAndSettle();
    expect(fake.opened, ['licence']);
    expect(find.widgetWithText(AppBar, 'Driving Licence'), findsOneWidget);
    expect(find.byType(InteractiveViewer), findsOneWidget);
  });
}
