// Recurring QStash reconciliation is intentionally disabled for now.
// Checkout expiration still uses one-off delayed QStash messages.
// Re-enable this explicit registration only when recurring reconciliation is needed.
//
// import { QstashService } from '../src/integrations/qstash/qstash.service';
//
// new QstashService().registerSchedule().then(
//   (id) => console.log('QStash reconciliation schedule:', id),
//   () => {
//     console.error('QStash schedule registration failed');
//     process.exitCode = 1;
//   },
// );
