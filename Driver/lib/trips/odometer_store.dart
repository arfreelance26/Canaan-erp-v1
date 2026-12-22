import 'dart:convert';
import 'dart:io';

import 'package:path_provider/path_provider.dart';

/// An odometer reading the driver gave when starting a trip: a photo, a typed
/// km, or both. Kept on the phone only for now (user's choice, 2026-12-15);
/// the ERP side isn't planned yet, so nothing is sent.
class OdometerReading {
  const OdometerReading({required this.tripId, required this.kind, this.km, this.photoPath, required this.takenAt});

  final String tripId;
  final String kind; // 'start' (more later, e.g. 'end')
  final int? km;
  final String? photoPath; // the app's own copy of the photo
  final DateTime takenAt;

  Map<String, dynamic> toJson() => {
    'trip_id': tripId,
    'kind': kind,
    'km': km,
    'photo': photoPath,
    'taken_at': takenAt.toIso8601String(),
  };

  factory OdometerReading.fromJson(Map<String, dynamic> j) => OdometerReading(
    tripId: j['trip_id'] as String,
    kind: j['kind'] as String,
    km: j['km'] as int?,
    photoPath: j['photo'] as String?,
    takenAt: DateTime.parse(j['taken_at'] as String),
  );
}

abstract class OdometerStore {
  /// Saves a reading; a photo at [photoPath] is copied into the app's own folder.
  Future<OdometerReading> save({required String tripId, required String kind, int? km, String? photoPath});
  Future<List<OdometerReading>> all();
}

/// Photos in the app documents folder under odometer/, the list in odometer/readings.json.
/// Both live in the app's private folder: gone if the app is uninstalled.
class FileOdometerStore implements OdometerStore {
  FileOdometerStore({Future<Directory> Function()? baseDir}) : _baseDir = baseDir ?? getApplicationDocumentsDirectory;

  final Future<Directory> Function() _baseDir;

  Future<Directory> _dir() async {
    final d = Directory('${(await _baseDir()).path}/odometer');
    if (!await d.exists()) await d.create(recursive: true);
    return d;
  }

  Future<File> _list() async => File('${(await _dir()).path}/readings.json');

  @override
  Future<List<OdometerReading>> all() async {
    final f = await _list();
    if (!await f.exists()) return [];
    try {
      return [
        for (final j in jsonDecode(await f.readAsString()) as List) OdometerReading.fromJson(j as Map<String, dynamic>),
      ];
    } catch (_) {
      return []; // a broken list file never blocks starting a trip
    }
  }

  @override
  Future<OdometerReading> save({required String tripId, required String kind, int? km, String? photoPath}) async {
    final now = DateTime.now();
    String? kept;
    if (photoPath != null) {
      final dot = photoPath.lastIndexOf('.');
      final ext = dot > photoPath.lastIndexOf('/') ? photoPath.substring(dot) : '.jpg';
      final safeId = tripId.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
      kept = '${(await _dir()).path}/${safeId}_${kind}_${now.millisecondsSinceEpoch}$ext';
      await File(photoPath).copy(kept);
    }
    final r = OdometerReading(tripId: tripId, kind: kind, km: km, photoPath: kept, takenAt: now);
    final list = [...await all(), r];
    final f = await _list();
    final tmp = File('${f.path}.tmp');
    await tmp.writeAsString(jsonEncode([for (final x in list) x.toJson()]), flush: true);
    await tmp.rename(f.path); // whole file or nothing
    return r;
  }
}

/// For tests.
class MemoryOdometerStore implements OdometerStore {
  final items = <OdometerReading>[];

  @override
  Future<List<OdometerReading>> all() async => List.of(items);

  @override
  Future<OdometerReading> save({required String tripId, required String kind, int? km, String? photoPath}) async {
    final r = OdometerReading(tripId: tripId, kind: kind, km: km, photoPath: photoPath, takenAt: DateTime.now());
    items.add(r);
    return r;
  }
}
