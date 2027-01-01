import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { CurrentReadingProvider } from '../lib/current-reading';

export default function RootLayout() {
  return (
    <CurrentReadingProvider>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false }} />
    </CurrentReadingProvider>
  );
}
