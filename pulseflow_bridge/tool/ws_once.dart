import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// Quick VM service probe: `dart run tool/ws_once.dart <wsUrl>`
Future<void> main(List<String> args) async {
  final wsUrl = args.first;
  try {
    final ws = await WebSocket.connect(wsUrl).timeout(const Duration(seconds: 5));
    ws.add(jsonEncode(<String, Object?>{'jsonrpc': '2.0', 'id': '1', 'method': 'getVM'}));
    final reply = await ws.first.timeout(const Duration(seconds: 5));
    final msg = jsonDecode('$reply') as Map;
    final result = msg['result'] as Map?;
    stdout.writeln('probe: ${result != null ? 'OK vm=${result['name']}' : 'FAIL ${msg['error']}'}');
    await ws.close();
  } catch (e) {
    stdout.writeln('probe: ERROR $e');
  }
}
