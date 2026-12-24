// Replaces Expo Router's built-in /_sitemap, which lists every route in the app
// (including the PIN-gated ones) to anyone who navigates to it.
import { Redirect } from 'expo-router';

export default function NoSitemap() {
  return <Redirect href="/" />;
}
