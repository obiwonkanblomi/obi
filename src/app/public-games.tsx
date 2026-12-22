// Clean URL for the public Games tab — renders the Browse experience with the
// Games tab active (bottom tab bar intact so visitors can explore the rest too).
import { BrowseScreen } from './public-feed';

export default function PublicGames() {
  return <BrowseScreen initialTab="games" />;
}
