import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:args/args.dart';
import 'package:pulseflow_bridge/pulseflow_bridge.dart';

Future<void> main(List<String> argv) async {
  final ArgParser parser = ArgParser()
    ..addOption(
      'package',
      abbr: 'p',
      help: 'Android package name of the app to watch (required).',
    )
    ..addOption('serial', abbr: 's', help: 'ADB serial (default: only device).')
    ..addOption(
      'interval-ms',
      defaultsTo: '2000',
      help: 'Light sample cadence (RSS/threads).',
    )
    ..addOption(
      'detail-every',
      defaultsTo: '15',
      help: 'Attach dumpsys meminfo every N samples (0 disables).',
    )
    ..addOption('duration-ms', help: 'Stop after this long (default: Ctrl+C).')
    ..addOption(
      'warmup-ms',
      defaultsTo: '20000',
      help: 'Cold-start window dropped from the trend.',
    )
    ..addOption('out', help: 'JSONL report path.')
    ..addOption(
      'start-timeout-ms',
      defaultsTo: '120000',
      help: 'How long to wait for the app to start (0 = forever).',
    )
    ..addFlag(
      'launch',
      negatable: false,
      help: 'Launch the app (monkey) before sampling.',
    )
    ..addFlag(
      'logcat',
      defaultsTo: true,
      help: 'Capture crashes / ANRs / LMK kills from logcat.',
    )
    ..addFlag(
      'json',
      negatable: false,
      help: 'Print the final summary as JSON.',
    )
    ..addFlag('help', abbr: 'h', negatable: false, help: 'Show this help.');

  final ArgResults args;
  try {
    args = parser.parse(argv);
  } on FormatException catch (error) {
    stderr.writeln('pulseflow-watch: ${error.message}');
    stderr.writeln(parser.usage);
    exit(64);
  }

  if (args['help'] as bool) {
    stdout.writeln(
        'pulseflow-watch — zero-overhead watchdog for a running app\n');
    stdout.writeln(parser.usage);
    return;
  }

  final String package = '${args['package'] ?? ''}'.trim();
  if (package.isEmpty) {
    stderr.writeln(
        'pulseflow-watch: --package is required (e.g. -p com.example.app)');
    stderr.writeln(parser.usage);
    exit(64);
  }

  final int startTimeoutMs =
      int.tryParse('${args['start-timeout-ms']}') ?? 120000;
  final int? durationMs = int.tryParse('${args['duration-ms'] ?? ''}');
  final int intervalMs = int.tryParse('${args['interval-ms']}') ?? 2000;
  if (intervalMs < 500) {
    stderr.writeln('pulseflow-watch: --interval-ms must be >= 500');
    exit(64);
  }

  final WatchSession session = WatchSession(
    WatchOptions(
      package: package,
      serial: args['serial'] as String?,
      interval: Duration(milliseconds: intervalMs),
      detailEvery: int.tryParse('${args['detail-every']}') ?? 15,
      warmup: Duration(
        milliseconds: int.tryParse('${args['warmup-ms']}') ?? 20000,
      ),
      duration: durationMs == null ? null : Duration(milliseconds: durationMs),
      out: args['out'] as String?,
      launch: args['launch'] as bool,
      logcat: args['logcat'] as bool,
      waitForStart: Duration(milliseconds: startTimeoutMs),
      adb: Platform.environment['ADB'] ?? 'adb',
    ),
  );

  final StreamSubscription<ProcessSignal> sigint =
      ProcessSignal.sigint.watch().listen((ProcessSignal _) {
    stdout.writeln('\n  stopping…');
    session.stop();
  });
  final StreamSubscription<ProcessSignal> sigterm =
      ProcessSignal.sigterm.watch().listen((ProcessSignal _) => session.stop());

  final WatchSummary summary;
  try {
    summary = await session.run();
  } on StateError catch (error) {
    stderr.writeln('pulseflow-watch: ${error.message}');
    await sigint.cancel();
    await sigterm.cancel();
    exit(69);
  }
  await sigint.cancel();
  await sigterm.cancel();

  if (args['json'] as bool) {
    stdout
        .writeln(const JsonEncoder.withIndent('  ').convert(summary.toJson()));
  }
  exit(summary.verdict == 'crash' ? 1 : 0);
}
