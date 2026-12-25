// app/scanner.tsx — kept only so an old link to /scanner still lands somewhere.
//
// Nothing in the app opens this route; every "Scan" button goes to /docscanner.
// The screen that lived here never worked: Export threw every time (copyAsync on
// the root expo-file-system module is a stub), its filters, sliders and page
// counter changed nothing, and its "crazzychat" target reported "Sent
// Successfully" without sending. The document scanner does all of it for real.
import { Redirect, useLocalSearchParams } from 'expo-router';

export default function ScannerRedirect() {
  const { chatId } = useLocalSearchParams<{ chatId?: string }>();
  return <Redirect href={{ pathname: '/docscanner', params: chatId ? { chatId } : {} } as any} />;
}
