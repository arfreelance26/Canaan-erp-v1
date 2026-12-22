import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import '../config.dart';
import '../l10n.dart';

/// The driver's documents as saved in the ERP's Our Drivers (no bank details).
class MyDocuments {
  const MyDocuments({
    this.licenceNumber,
    this.licenceExpiry,
    this.licenceUploaded = false,
    this.aadhaarNumber,
    this.aadhaarUploaded = false,
    this.panNumber,
    this.esiNumber,
    this.form11,
    this.agreementSigned,
  });

  final String? licenceNumber;
  final DateTime? licenceExpiry;
  final bool licenceUploaded;
  final String? aadhaarNumber;
  final bool aadhaarUploaded;
  final String? panNumber;
  final String? esiNumber;
  final String? form11; // Yes / No
  final String? agreementSigned; // Yes / No

  factory MyDocuments.fromJson(Map<String, dynamic> j) => MyDocuments(
    licenceNumber: j['licence_number'] as String?,
    licenceExpiry: j['licence_expiry'] == null ? null : DateTime.parse(j['licence_expiry'] as String),
    licenceUploaded: (j['licence_file'] as Map<String, dynamic>?)?['uploaded'] == true,
    aadhaarNumber: j['aadhaar_number'] as String?,
    aadhaarUploaded: (j['aadhaar_file'] as Map<String, dynamic>?)?['uploaded'] == true,
    panNumber: j['pan_number'] as String?,
    esiNumber: j['esi_number'] as String?,
    form11: j['form_11'] as String?,
    agreementSigned: j['agreement_signed'] as String?,
  );
}

/// One document of the driver's truck (no dates: nothing about expiry is shown).
class TruckDoc {
  const TruckDoc({
    required this.key,
    required this.name,
    this.number,
    this.uploaded = false,
    this.notApplicable = false,
  });

  final String key; // rc, fc, road_tax, insurance, national_permit, local_permit, pollution_cert
  final String name; // RC, FC, Road Tax ...
  final String? number;
  final bool uploaded;
  final bool notApplicable; // marked Not Applicable for this truck in Our Fleet

  factory TruckDoc.fromJson(Map<String, dynamic> j) => TruckDoc(
    key: j['key'] as String,
    name: j['name'] as String,
    number: j['number'] as String?,
    uploaded: j['uploaded'] == true,
    notApplicable: j['not_applicable'] == true,
  );
}

/// The truck whose papers the driver needs: the current trip's truck, else
/// their assigned truck. [truck] null = no truck.
class TruckDocuments {
  const TruckDocuments({this.truck, this.source, this.tripId, this.documents = const []});

  final String? truck; // registration number
  final String? source; // 'trip' or 'assigned'
  final String? tripId;
  final List<TruckDoc> documents;

  factory TruckDocuments.fromJson(Map<String, dynamic> j) => TruckDocuments(
    truck: j['truck'] as String?,
    source: j['source'] as String?,
    tripId: j['trip_id'] as String?,
    documents: [for (final d in (j['documents'] as List? ?? const [])) TruckDoc.fromJson(d as Map<String, dynamic>)],
  );
}

/// An uploaded file: its bytes and what it is (image/png, application/pdf ...).
class DocFile {
  const DocFile(this.bytes, this.mime);

  final Uint8List bytes;
  final String mime;

  bool get isPdf => mime == 'application/pdf';
}

/// Which file: 'licence' or 'aadhaar'.
typedef DocKind = String;

class DocumentsProblem implements Exception {
  const DocumentsProblem(this.message, {this.loggedOut = false});

  final String message;
  final bool loggedOut;

  @override
  String toString() => message;
}

abstract class DocumentsService {
  Future<MyDocuments> myDocuments();
  Future<DocFile> file(DocKind kind);
  Future<TruckDocuments> truckDocuments();
  Future<DocFile> truckFile(String key);

  /// The driver's own photo from Our Drivers, or null when none is uploaded.
  Future<Uint8List?> myPhoto();
}

class BackendDocumentsService implements DocumentsService {
  BackendDocumentsService({required this.token, http.Client? client, String? baseUrl})
    : _client = client ?? http.Client(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), '');

  final String token;
  final http.Client _client;
  final String _base;

  Future<http.Response> _get(String path) async {
    try {
      return await _client
          .get(Uri.parse('$_base/driver-app$path'), headers: {'Authorization': 'Bearer $token'})
          .timeout(const Duration(seconds: 30));
    } on TimeoutException {
      throw DocumentsProblem(tr('The server is taking too long. Please try again.'));
    } on Exception {
      throw DocumentsProblem(tr("Can't reach the server. Check your internet."));
    }
  }

  static String? _detail(http.Response res) {
    try {
      final d = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
      return d is String ? trServer(d) : null;
    } catch (_) {
      return null;
    }
  }

  void _check(http.Response res, String fallback) {
    if (res.statusCode == 200) return;
    if (res.statusCode == 401) throw DocumentsProblem(tr('Please log in again.'), loggedOut: true);
    throw DocumentsProblem(_detail(res) ?? '$fallback (${res.statusCode}).');
  }

  @override
  Future<MyDocuments> myDocuments() async {
    final res = await _get('/my-documents');
    _check(res, tr("Couldn't load your documents"));
    return MyDocuments.fromJson(jsonDecode(res.body) as Map<String, dynamic>);
  }

  @override
  Future<DocFile> file(DocKind kind) async {
    return _file('/my-documents/$kind');
  }

  @override
  Future<TruckDocuments> truckDocuments() async {
    final res = await _get('/truck-documents');
    _check(res, tr("Couldn't load the truck's documents"));
    return TruckDocuments.fromJson(jsonDecode(res.body) as Map<String, dynamic>);
  }

  @override
  Future<DocFile> truckFile(String key) => _file('/truck-documents/$key');

  @override
  Future<Uint8List?> myPhoto() async {
    final res = await _get('/my-photo');
    if (res.statusCode == 404) return null;
    _check(res, tr("Couldn't load your photo"));
    return res.bodyBytes;
  }

  Future<DocFile> _file(String path) async {
    final res = await _get(path);
    _check(res, tr("Couldn't open the file"));
    final mime = (res.headers['content-type'] ?? '').split(';').first.trim();
    return DocFile(res.bodyBytes, mime);
  }
}

/// USE_BACKEND=false: sample details and no uploaded files.
class DemoDocumentsService implements DocumentsService {
  const DemoDocumentsService();

  @override
  Future<Uint8List?> myPhoto() async => null;

  @override
  Future<MyDocuments> myDocuments() async => MyDocuments(
    licenceNumber: 'TN69 20180012345',
    licenceExpiry: DateTime.now().add(const Duration(days: 400)),
    aadhaarNumber: '1234 5678 9012',
    panNumber: 'ABCDE1234F',
    esiNumber: 'TN/100/123456789',
    form11: 'Yes',
    agreementSigned: 'Yes',
  );

  @override
  Future<DocFile> file(DocKind kind) async =>
      throw DocumentsProblem(tr('Demo mode: no files. Turn on the backend to see uploaded documents.'));

  @override
  Future<TruckDocuments> truckDocuments() async => const TruckDocuments(
    truck: 'TN 69 AB 1234',
    source: 'trip',
    tripId: 'TRP-0000',
    documents: [
      TruckDoc(key: 'rc', name: 'RC'),
      TruckDoc(key: 'fc', name: 'FC'),
      TruckDoc(key: 'road_tax', name: 'Road Tax', number: 'RT-12345'),
      TruckDoc(key: 'insurance', name: 'Insurance'),
      TruckDoc(key: 'national_permit', name: 'National Permit', number: 'NP-2024-001'),
      TruckDoc(key: 'local_permit', name: 'Local Permit', notApplicable: true),
      TruckDoc(key: 'pollution_cert', name: 'PUC (Pollution)', number: 'PUC-778'),
    ],
  );

  @override
  Future<DocFile> truckFile(String key) => file(key);
}
