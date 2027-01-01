import type { ComponentType } from "react";
import {
  Award,
  BookOpen,
  Camera,
  Check,
  Code2,
  Crown,
  Flame,
  Gem,
  Heart,
  Leaf,
  Medal,
  Music2,
  Palette,
  Rocket,
  Shield,
  Sparkles,
  Star,
  Trophy,
  Wrench,
  Zap,
} from "lucide-react";

type IconComponent = ComponentType<{ size?: number | string; className?: string; "aria-hidden"?: boolean | "true" | "false" }>;

const ICONS: Record<string, IconComponent> = {
  award: Award,
  shield: Shield,
  star: Star,
  heart: Heart,
  crown: Crown,
  zap: Zap,
  flame: Flame,
  sparkles: Sparkles,
  leaf: Leaf,
  gem: Gem,
  rocket: Rocket,
  music: Music2,
  code: Code2,
  camera: Camera,
  book: BookOpen,
  trophy: Trophy,
  medal: Medal,
  check: Check,
  wrench: Wrench,
  palette: Palette,
};

/** Built-in, whitelisted badge icons. Unknown names fall back to `award`. */
export function BadgeIcon({ name, size = 14 }: { name: string; size?: number }) {
  const Icon = ICONS[name] ?? Award;
  return <Icon size={size} aria-hidden="true" />;
}
