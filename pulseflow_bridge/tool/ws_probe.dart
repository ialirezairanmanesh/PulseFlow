import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// Sends a `discover` (and optional `connect`) request to the bridge over its
/// WebSocket and prints the replies.
///
/// Usage: dart run tool/ws_probe.dart [port] [wsUrlToConnect]
Future<void> main(List<String> args) async {
  final int port = args.isNotEmpty ? int.tryParse(args[0]) ?? 3847 : 3847;
  final String? connectUrl = args.length > 1 ? args[1] : null;
  final ws = await WebSocket.connect('ws://127.0.0.1:$port/bridge');
  final Stream<Map<String, dynamic>> frames =
      ws.asBroadcastStream().map((dynamic data) {
    return (jsonDecode('$data') as Map).cast<String, dynamic>();
  });

  frames.listen((Map<String, dynamic> msg) {
    stdout.writeln('${msg['type']}: ${jsonEncode(msg).length} bytes');
    if (msg['type'] == 'discover') {
      stdout.writeln(
          const JsonEncoder.withIndent('  ').convert(msg['apps']));
    }
    if (msg['type'] == 'status') {
      stdout.writeln('status: ${msg['status']} — ${msg['message']}');
    }
  });

  ws.add(jsonEncode(<String, Object?>{'type': 'discover'}));
  await Future<void>.delayed(const Duration(seconds: 5));
  if (connectUrl != null) {
    ws.add(jsonEncode(<String, Object?>{'type': 'connect', 'url': connectUrl}));
    await Future<void>.delayed(const Duration(seconds: 20));
  }
  await ws.close();
}
