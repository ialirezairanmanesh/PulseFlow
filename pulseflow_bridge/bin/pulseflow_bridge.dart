import 'dart:io';

import 'package:args/args.dart';
import 'package:pulseflow_bridge/pulseflow_bridge.dart';

/// The bridge only ever talks to localhost services (Dart VM services, adb
/// forwards, the dashboard). dart:io's `HttpClient` honours `http_proxy` by
/// default, and `no_proxy` entries like `127.0.0.0/8` (CIDR) are not matched
/// against the host — so on machines with a local proxy (V2Ray/Clash/…) every
/// VM Service connection and discovery probe gets tunnelled out and comes back
/// as HTTP 503. Force direct connections for everything this process does.
class _DirectHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final HttpClient client = super.createHttpClient(context)
      ..findProxy = (_) => 'DIRECT';
    return client;
  }
}

Future<void> main(List<String> argv) async {
  HttpOverrides.global = _DirectHttpOverrides();
  final ArgParser parser = ArgParser()
    ..addOption(
      'port',
      abbr: 'p',
      defaultsTo: Platform.environment['PULSEFLOW_BRIDGE_PORT'] ?? '3847',
      help: 'Port to listen on.',
    )
    ..addOption('host', defaultsTo: '0.0.0.0', help: 'Interface to bind.');

  final ArgResults args = parser.parse(argv);
  final int port = int.tryParse('${args['port']}') ?? 3847;
  final PulseBridgeServer server =
      PulseBridgeServer(host: '${args['host']}', port: port);
  final Uri uri = await server.start();
  stdout.writeln('PulseFlow bridge listening on $uri (ws path /bridge)');
}
