import '../pill.dart';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:open_filex/open_filex.dart';
import 'package:path_provider/path_provider.dart';

import 'documents_service.dart';
import '../l10n.dart';

/// Opens an uploaded document: a picture full screen in the app (pinch to
/// zoom), a PDF in the phone's own PDF viewer (from a private temporary copy).
/// Problems are shown in a pill (showProblemPill). Shared by My Documents and Truck Documents.
Future<void> showDocFile(
  BuildContext context, {
  required Future<DocFile> Function() load,
  required String title,
  required String tempName,
  VoidCallback? onLoggedOut,
}) async {
  final overlay = Overlay.of(context, rootOverlay: true);
  final navigator = Navigator.of(context);
  try {
    final f = await load();
    if (f.isPdf) {
      final dir = await getTemporaryDirectory();
      final path = '${dir.path}/$tempName.pdf';
      await File(path).writeAsBytes(f.bytes, flush: true);
      final r = await OpenFilex.open(path, type: 'application/pdf');
      if (r.type != ResultType.done) {
        showProblemPill(overlay, tr('No app on this phone can open PDFs.'));
      }
    } else {
      await navigator.push(
        MaterialPageRoute<void>(
          builder: (_) => ImageViewer(title: title, file: f),
        ),
      );
    }
  } on DocumentsProblem catch (e) {
    if (e.loggedOut) onLoggedOut?.call();
    showProblemPill(overlay, e.message);
  } catch (_) {
    showProblemPill(overlay, tr("Couldn't open the file."));
  }
}

/// A full-screen picture of an uploaded document; pinch to zoom.
class ImageViewer extends StatelessWidget {
  const ImageViewer({super.key, required this.title, required this.file});

  final String title;
  final DocFile file;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        title: Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w600)),
      ),
      body: InteractiveViewer(
        maxScale: 5,
        child: Center(child: Image.memory(file.bytes, fit: BoxFit.contain)),
      ),
    );
  }
}
