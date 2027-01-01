/**
 * Local Unicode emoji dataset for the Emoji Center. Everything is bundled with
 * the app (no runtime downloads, no tracking) and every label is localized.
 */
export type EmojiCategoryId =
  | "recent"
  | "server"
  | "smileys"
  | "people"
  | "animals"
  | "food"
  | "activities"
  | "travel"
  | "objects"
  | "symbols"
  | "flags";

export interface UnicodeEmoji {
  /** Canonical emoji sequence (multi-codepoint sequences are kept intact). */
  e: string;
  en: string;
  fa: string;
  /** Extra search keywords (English + Persian). */
  kw: string;
  /** True when a single Fitzpatrick skin tone modifier can be appended. */
  tone?: boolean;
}

export interface EmojiCategoryDef {
  id: EmojiCategoryId;
  /** Fallback icon shown in the category rail; labels come from i18n. */
  icon: string;
}

export const EMOJI_CATEGORIES: EmojiCategoryDef[] = [
  { id: "recent", icon: "🕘" },
  { id: "server", icon: "✨" },
  { id: "smileys", icon: "😀" },
  { id: "people", icon: "🧑" },
  { id: "animals", icon: "🐻" },
  { id: "food", icon: "🍔" },
  { id: "activities", icon: "⚽" },
  { id: "travel", icon: "✈️" },
  { id: "objects", icon: "💡" },
  { id: "symbols", icon: "❤️" },
  { id: "flags", icon: "🏁" },
];

export const UNICODE_CATEGORY_IDS: EmojiCategoryId[] = [
  "smileys",
  "people",
  "animals",
  "food",
  "activities",
  "travel",
  "objects",
  "symbols",
  "flags",
];

export interface SkinToneDef {
  /** Empty string means the default (no modifier) tone. */
  modifier: string;
  color: string;
}

export const SKIN_TONES: SkinToneDef[] = [
  { modifier: "", color: "#ffd93b" },
  { modifier: "\u{1F3FB}", color: "#f7d7c4" },
  { modifier: "\u{1F3FC}", color: "#f1c27d" },
  { modifier: "\u{1F3FD}", color: "#e0ac69" },
  { modifier: "\u{1F3FE}", color: "#c68642" },
  { modifier: "\u{1F3FF}", color: "#8d5524" },
];

/** Append a Fitzpatrick modifier to tone-capable base emojis only. */
export function applySkinTone(emoji: UnicodeEmoji, modifier: string): string {
  if (!emoji.tone || !modifier) return emoji.e;
  return emoji.e + modifier;
}

function item(e: string, en: string, fa: string, kw: string, tone = false): UnicodeEmoji {
  return { e, en, fa, kw, tone };
}

export const UNICODE_EMOJIS: Record<Exclude<EmojiCategoryId, "recent" | "server">, UnicodeEmoji[]> = {
  smileys: [
    item("😀", "Grinning face", "صورت خندان", "happy smile grin شاد خنده"),
    item("😃", "Grinning face with big eyes", "خندان با چشم‌های درشت", "happy joy smile"),
    item("😄", "Grinning face with smiling eyes", "خندان با چشم‌های خندان", "happy joy laugh"),
    item("😁", "Beaming face with smiling eyes", "خندان با دندان‌های نمایان", "grin teeth"),
    item("😆", "Grinning squinting face", "خندان با چشم‌های بسته", "laugh haha"),
    item("😅", "Grinning face with sweat", "خندان با عرق", "sweat relief"),
    item("🤣", "Rolling on the floor laughing", "از خنده غلت زدن", "rofl lol funny"),
    item("😂", "Face with tears of joy", "صورت با اشک شوق", "laugh cry lol funny گریه خنده"),
    item("🙂", "Slightly smiling face", "صورت با لبخند ملایم", "smile ok"),
    item("🙃", "Upside-down face", "صورت وارونه", "silly irony"),
    item("😉", "Winking face", "صورت چشمک‌زن", "wink flirt"),
    item("😊", "Smiling face with smiling eyes", "صورت خندان با چشم‌های خندان", "blush happy"),
    item("😇", "Smiling face with halo", "صورت خندان با هاله", "angel innocent"),
    item("🥰", "Smiling face with hearts", "صورت خندان با قلب‌ها", "love adore"),
    item("😍", "Smiling face with heart-eyes", "صورت خندان با چشم‌های قلبی", "love crush"),
    item("🤩", "Star-struck", "ستاره‌ای شده", "star wow excited"),
    item("😘", "Face blowing a kiss", "صورت بوسه‌فرست", "kiss love"),
    item("😋", "Face savoring food", "صورت لذت از غذا", "yummy delicious"),
    item("😜", "Winking face with tongue", "صورت چشمک‌زن با زبان", "silly joke"),
    item("🤔", "Thinking face", "صورت متفکر", "think hmm"),
    item("🤨", "Face with raised eyebrow", "صورت با ابروی بالا", "skeptical doubt"),
    item("😐", "Neutral face", "صورت بی‌حالت", "flat meh"),
    item("😴", "Sleeping face", "صورت خوابیده", "sleep tired"),
    item("😷", "Face with medical mask", "صورت با ماسک", "mask sick"),
    item("🤒", "Face with thermometer", "صورت با تب‌سنج", "sick fever"),
    item("🤢", "Nauseated face", "صورت تهوع‌آور", "sick gross"),
    item("🥳", "Partying face", "صورت جشن‌گرفته", "party celebrate"),
    item("😎", "Smiling face with sunglasses", "صورت خندان با عینک آفتابی", "cool sun"),
    item("😭", "Loudly crying face", "صورت با گریه بلند", "sad cry sob"),
    item("😡", "Pouting face", "صورت عصبانی", "angry mad"),
    item("😱", "Face screaming in fear", "صورت فریاد از ترس", "scared shock"),
    item("😳", "Flushed face", "صورت سرخ‌شده", "embarrassed blush"),
    item("🥺", "Pleading face", "صورت التماس‌کن", "please puppy eyes"),
    item("😬", "Grimacing face", "صورت ناراحت", "awkward nervous"),
    item("🤯", "Exploding head", "سر منفجرشده", "mind blown shock"),
  ],
  people: [
    item("👋", "Waving hand", "دست تکان‌دادن", "hello hi bye wave سلام خداحافظ", true),
    item("👍", "Thumbs up", "شست رو به بالا", "like approve ok yes تایید", true),
    item("👎", "Thumbs down", "شست رو به پایین", "dislike no bad", true),
    item("👏", "Clapping hands", "دست زدن", "applause bravo clap", true),
    item("🙌", "Raising hands", "دست‌ها را بالا بردن", "hooray yay celebrate", true),
    item("🙏", "Folded hands", "دست‌های به‌هم‌چسبیده", "please thanks pray", true),
    item("🤝", "Handshake", "دست‌دادن", "deal agreement agree", true),
    item("💪", "Flexed biceps", "بازوی عضلانی", "strong power muscle", true),
    item("👌", "OK hand", "دست اوکی", "ok perfect fine", true),
    item("👊", "Fist bump", "مشت", "punch fist"),
    item("✌️", "Victory hand", "علامت پیروزی", "peace victory"),
    item("🤞", "Crossed fingers", "انگشتان گره‌خورده", "luck hope"),
    item("👶", "Baby", "نوزاد", "infant child", true),
    item("👦", "Boy", "پسر", "child kid", true),
    item("👧", "Girl", "دختر", "child kid", true),
    item("👨", "Man", "مرد", "person adult", true),
    item("👩", "Woman", "زن", "person adult", true),
    item("🧑", "Person", "شخص", "adult human", true),
    item("👴", "Old man", "مرد پیر", "grandpa elder", true),
    item("👵", "Old woman", "زن پیر", "grandma elder", true),
    item("🙋", "Person raising hand", "شخص دست‌بالا", "question here me", true),
    item("🙅", "Person gesturing NO", "شخص علامت نه", "no stop forbid", true),
    item("🙆", "Person gesturing OK", "شخص علامت اوکی", "ok yes", true),
    item("🤷", "Person shrugging", "شخص شانه‌بالا", "dunno whatever", true),
    item("🤦", "Person facepalming", "شخص با دست روی صورت", "disbelief stupid", true),
    item("💁", "Person tipping hand", "شخص با دست اشاره‌کننده", "info sass", true),
    item("💃", "Woman dancing", "زن در حال رقص", "dance salsa", true),
    item("🕺", "Man dancing", "مرد در حال رقص", "dance disco", true),
    item("🏃", "Person running", "شخص در حال دویدن", "run fast sport", true),
    item("🚶", "Person walking", "شخص در حال راه‌رفتن", "walk pedestrian", true),
    item("👮", "Police officer", "افسر پلیس", "cop police", true),
    item("👷", "Construction worker", "کارگر ساختمان", "builder work", true),
    item("💂", "Guard", "نگهبان", "royal guard", true),
    item("👨‍👩‍👧‍👦", "Family", "خانواده", "family parents children"),
    item("👩‍💻", "Woman technologist", "زن متخصص فناوری", "developer coder programmer"),
    item("🧑‍🎨", "Artist", "هنرمند", "painter creative"),
    item("💑", "Couple with heart", "زوج با قلب", "love couple"),
  ],
  animals: [
    item("🐶", "Dog face", "صورت سگ", "puppy pet dog سگ"),
    item("🐱", "Cat face", "صورت گربه", "kitten pet cat گربه"),
    item("🐭", "Mouse face", "صورت موش", "mouse rodent"),
    item("🐹", "Hamster", "همستر", "pet rodent"),
    item("🐰", "Rabbit face", "صورت خرگوش", "bunny rabbit خرگوش"),
    item("🦊", "Fox", "روباه", "fox smart roobah"),
    item("🐻", "Bear", "خرس", "bear teddy"),
    item("🐼", "Panda", "پاندا", "panda bear"),
    item("🐨", "Koala", "کوالا", "koala australia"),
    item("🐯", "Tiger face", "صورت ببر", "tiger stripe"),
    item("🦁", "Lion", "شیر", "lion king"),
    item("🐮", "Cow face", "صورت گاو", "cow milk"),
    item("🐷", "Pig face", "صورت خوک", "pig oink"),
    item("🐸", "Frog", "قورباغه", "frog toad"),
    item("🐵", "Monkey face", "صورت میمون", "monkey ape"),
    item("🐔", "Chicken", "مرغ", "chicken hen rooster"),
    item("🐧", "Penguin", "پنگوئن", "penguin bird cold"),
    item("🐦", "Bird", "پرنده", "bird tweet"),
    item("🦆", "Duck", "اردک", "duck quack"),
    item("🦉", "Owl", "جغد", "owl wise night"),
    item("🦄", "Unicorn", "اسب تک‌شاخ", "unicorn magic"),
    item("🐝", "Honeybee", "زنبور عسل", "bee honey insect"),
    item("🦋", "Butterfly", "پروانه", "butterfly insect"),
    item("🐢", "Turtle", "لاک‌پشت", "turtle tortoise slow"),
    item("🐙", "Octopus", "هشت‌پا", "octopus sea"),
    item("🦀", "Crab", "خرچنگ", "crab sea"),
    item("🐬", "Dolphin", "دلفین", "dolphin sea smart"),
    item("🐳", "Spouting whale", "نهنگ آب‌فشان", "whale ocean"),
    item("🦈", "Shark", "کوسه", "shark sea"),
    item("🌵", "Cactus", "کاکتوس", "cactus plant desert"),
    item("🌲", "Evergreen tree", "درخت همیشه‌سبز", "tree forest pine"),
    item("🌸", "Cherry blossom", "شکوفه گیلاس", "flower spring sakura"),
    item("🌻", "Sunflower", "آفتابگردان", "flower sun"),
    item("🌈", "Rainbow", "رنگین‌کمان", "rainbow color pride"),
  ],
  food: [
    item("🍏", "Green apple", "سیب سبز", "apple fruit"),
    item("🍎", "Red apple", "سیب سرخ", "apple fruit"),
    item("🍌", "Banana", "موز", "banana fruit"),
    item("🍇", "Grapes", "انگور", "grapes fruit"),
    item("🍓", "Strawberry", "توت‌فرنگی", "strawberry fruit berry"),
    item("🍉", "Watermelon", "هندوانه", "watermelon fruit summer"),
    item("🍕", "Pizza", "پیتزا", "pizza food italian"),
    item("🍔", "Hamburger", "همبرگر", "burger food fastfood"),
    item("🍟", "French fries", "سیب‌زمینی سرخ‌کرده", "fries fastfood"),
    item("🌭", "Hot dog", "هات‌داگ", "hotdog sausage"),
    item("🌮", "Taco", "تاکو", "taco mexican"),
    item("🍣", "Sushi", "سوشی", "sushi japanese fish"),
    item("🍜", "Steaming bowl", "کاسه داغ", "noodles ramen soup"),
    item("🍝", "Spaghetti", "اسپاگتی", "pasta spaghetti"),
    item("🍚", "Cooked rice", "برنج پخته", "rice bowl"),
    item("🍢", "Oden", "اودن", "skewer kebab"),
    item("🍦", "Soft ice cream", "بستنی قیفی", "icecream dessert"),
    item("🍩", "Doughnut", "دونات", "donut sweet"),
    item("🍪", "Cookie", "کوکی", "cookie biscuit"),
    item("🎂", "Birthday cake", "کیک تولد", "cake birthday"),
    item("🍫", "Chocolate bar", "تخته شکلات", "chocolate candy"),
    item("🍿", "Popcorn", "پاپ‌کورن", "popcorn movie"),
    item("🍵", "Teacup without handle", "فنجان چای", "tea green"),
    item("☕", "Hot beverage", "نوشیدنی داغ", "coffee tea cafe"),
    item("🧃", "Beverage box", "جعبه نوشیدنی", "juice box drink"),
    item("🥤", "Cup with straw", "لیوان با نی", "soda drink"),
    item("🍺", "Beer mug", "لیوان آبجو", "beer pub"),
    item("🥗", "Green salad", "سالاد سبز", "salad healthy"),
    item("🍞", "Bread", "نان", "bread loaf"),
    item("🧀", "Cheese wedge", "قاچ پنیر", "cheese dairy"),
  ],
  activities: [
    item("⚽", "Soccer ball", "توپ فوتبال", "soccer football sport"),
    item("🏀", "Basketball", "توپ بسکتبال", "basketball sport"),
    item("🏈", "American football", "فوتبال آمریکایی", "football sport"),
    item("⚾", "Baseball", "بیسبال", "baseball sport"),
    item("🎾", "Tennis", "تنیس", "tennis sport"),
    item("🏐", "Volleyball", "والیبال", "volleyball sport"),
    item("🏆", "Trophy", "جام", "trophy win award"),
    item("🥇", "1st place medal", "مدال طلا", "gold medal first"),
    item("🎯", "Direct hit", "هدف‌گیری دقیق", "target bullseye darts"),
    item("🎮", "Video game", "بازی ویدئویی", "game controller gaming"),
    item("🕹️", "Joystick", "دسته بازی", "arcade game"),
    item("🎲", "Game die", "تاس بازی", "dice game"),
    item("🎨", "Artist palette", "پالت نقاش", "art paint palette"),
    item("🎤", "Microphone", "میکروفون", "mic sing karaoke"),
    item("🎧", "Headphone", "هدفون", "headphones music"),
    item("🎸", "Guitar", "گیتار", "guitar music rock"),
    item("🎹", "Musical keyboard", "کیبورد موسیقی", "piano keyboard music"),
    item("🥁", "Drum", "طبل", "drum music"),
    item("🎬", "Clapper board", "کلاکت فیلم", "movie film action"),
    item("🎉", "Party popper", "شیرینی جشن", "party celebration tada"),
    item("🎊", "Confetti ball", "توپ کاغذرنگی", "confetti celebrate"),
    item("🎁", "Wrapped gift", "هدیه بسته‌بندی‌شده", "gift present"),
    item("🎈", "Balloon", "بادکنک", "balloon party"),
    item("🎓", "Graduation cap", "کلاه فارغ‌التحصیلی", "graduation school"),
    item("🏅", "Sports medal", "مدال ورزشی", "medal sport"),
  ],
  travel: [
    item("🚗", "Automobile", "خودرو", "car drive"),
    item("🚕", "Taxi", "تاکسی", "taxi cab"),
    item("🚌", "Bus", "اتوبوس", "bus transit"),
    item("🚑", "Ambulance", "آمبولانس", "ambulance emergency"),
    item("🚒", "Fire engine", "ماشین آتش‌نشانی", "firetruck emergency"),
    item("🚲", "Bicycle", "دوچرخه", "bike bicycle"),
    item("🏍️", "Motorcycle", "موتورسیکلت", "motorbike"),
    item("🚂", "Locomotive", "لوکوموتیو", "train engine"),
    item("✈️", "Airplane", "هواپیما", "plane travel flight"),
    item("🚀", "Rocket", "موشک", "rocket launch space"),
    item("🚁", "Helicopter", "هلیکوپتر", "helicopter"),
    item("⛵", "Sailboat", "قایق بادبانی", "boat sail"),
    item("🚢", "Ship", "کشتی", "ship cruise"),
    item("🏠", "House", "خانه", "home house"),
    item("🏢", "Office building", "ساختمان اداری", "office building"),
    item("🏥", "Hospital", "بیمارستان", "hospital"),
    item("🏦", "Bank", "بانک", "bank"),
    item("🏨", "Hotel", "هتل", "hotel"),
    item("🏰", "Castle", "قلعه", "castle palace"),
    item("🗼", "Tokyo tower", "برج توکیو", "tower landmark"),
    item("🗽", "Statue of Liberty", "مجسمه آزادی", "liberty statue"),
    item("🏝️", "Desert island", "جزیره متروکه", "island beach vacation"),
    item("🏔️", "Snow-capped mountain", "کوه برفی", "mountain snow"),
    item("🌋", "Volcano", "آتشفشان", "volcano eruption"),
    item("🏕️", "Camping", "کمپینگ", "camp tent"),
    item("🌍", "Globe showing Europe-Africa", "کره زمین", "earth globe world"),
    item("🌙", "Crescent moon", "ماه هلالی", "moon night"),
    item("⭐", "Star", "ستاره", "star favorite"),
  ],
  objects: [
    item("⌚", "Watch", "ساعت مچی", "watch time"),
    item("📱", "Mobile phone", "تلفن همراه", "phone mobile"),
    item("💻", "Laptop", "لپ‌تاپ", "laptop computer"),
    item("⌨️", "Keyboard", "صفحه‌کلید", "keyboard typing"),
    item("🖥️", "Desktop computer", "رایانه رومیزی", "desktop monitor"),
    item("📷", "Camera", "دوربین", "camera photo"),
    item("🎥", "Movie camera", "دوربین فیلم‌برداری", "video camera film"),
    item("📺", "Television", "تلویزیون", "tv television"),
    item("📻", "Radio", "رادیو", "radio"),
    item("💡", "Light bulb", "لامپ", "idea bulb light"),
    item("🔦", "Flashlight", "چراغ‌قوه", "torch flashlight"),
    item("📚", "Books", "کتاب‌ها", "books study library"),
    item("📖", "Open book", "کتاب باز", "book read"),
    item("📝", "Memo", "یادداشت", "note memo write"),
    item("✏️", "Pencil", "مداد", "pencil write"),
    item("📎", "Paperclip", "گیره کاغذ", "clip attachment"),
    item("📌", "Pushpin", "سنجاق", "pin pushpin"),
    item("🔑", "Key", "کلید", "key lock"),
    item("🔒", "Locked", "قفل", "lock secure"),
    item("🔔", "Bell", "زنگ", "bell notification"),
    item("🎒", "Backpack", "کوله‌پشتی", "bag backpack"),
    item("👑", "Crown", "تاج", "crown king"),
    item("💎", "Gem stone", "سنگ قیمتی", "diamond gem"),
    item("🔧", "Wrench", "آچار", "wrench tool"),
    item("🔨", "Hammer", "چکش", "hammer tool"),
    item("🧲", "Magnet", "آهن‌ربا", "magnet"),
    item("🧪", "Test tube", "لوله آزمایش", "science chemistry"),
    item("💊", "Pill", "قرص", "medicine pill"),
    item("🛒", "Shopping cart", "چرخ خرید", "cart shopping"),
    item("💰", "Money bag", "کیسه پول", "money bag rich"),
  ],
  symbols: [
    item("❤️", "Red heart", "قلب سرخ", "love heart red"),
    item("🧡", "Orange heart", "قلب نارنجی", "love orange"),
    item("💛", "Yellow heart", "قلب زرد", "love yellow"),
    item("💚", "Green heart", "قلب سبز", "love green"),
    item("💙", "Blue heart", "قلب آبی", "love blue"),
    item("💜", "Purple heart", "قلب بنفش", "love purple"),
    item("🖤", "Black heart", "قلب سیاه", "love black"),
    item("💔", "Broken heart", "قلب شکسته", "heartbreak sad"),
    item("💯", "Hundred points", "صد امتیاز", "100 perfect"),
    item("✅", "Check mark button", "دکمه تایید", "check done yes"),
    item("❌", "Cross mark", "علامت ضربدر", "no cross wrong"),
    item("⚠️", "Warning", "هشدار", "warning caution"),
    item("❓", "Question mark", "علامت سوال", "question help"),
    item("❗", "Exclamation mark", "علامت تعجب", "exclamation important"),
    item("✨", "Sparkles", "درخشش", "sparkles magic shiny"),
    item("🔥", "Fire", "آتش", "fire hot lit"),
    item("⚡", "High voltage", "ولتاژ بالا", "lightning bolt zap"),
    item("🌟", "Glowing star", "ستاره درخشان", "star glow"),
    item("💤", "Zzz", "خواب", "sleep zzz"),
    item("💬", "Speech balloon", "حباب گفتار", "chat message talk"),
    item("💭", "Thought balloon", "حباب فکر", "thought think"),
    item("🎵", "Musical note", "نت موسیقی", "music note"),
    item("🎶", "Musical notes", "نت‌های موسیقی", "music notes"),
    item("🔴", "Red circle", "دایره سرخ", "red circle"),
    item("🟢", "Green circle", "دایره سبز", "green circle online"),
    item("🔵", "Blue circle", "دایره آبی", "blue circle"),
    item("🟡", "Yellow circle", "دایره زرد", "yellow circle"),
    item("♻️", "Recycling symbol", "نماد بازیافت", "recycle"),
    item("✔️", "Check mark", "علامت تیک", "check tick"),
    item("➕", "Plus", "به‌علاوه", "plus add"),
  ],
  flags: [
    item("🏁", "Chequered flag", "پرچم شطرنجی", "finish race flag"),
    item("🚩", "Triangular flag", "پرچم مثلثی", "flag marker"),
    item("🎌", "Crossed flags", "پرچم‌های ضربدری", "flags japan"),
    item("🏴", "Black flag", "پرچم سیاه", "flag black"),
    item("🏳️", "White flag", "پرچم سفید", "flag white peace"),
    item("🏳️‍🌈", "Rainbow flag", "پرچم رنگین‌کمان", "pride rainbow flag"),
    item("🇮🇷", "Flag of Iran", "پرچم ایران", "iran persian flag"),
    item("🇺🇸", "Flag of United States", "پرچم ایالات متحده", "usa america flag"),
    item("🇬🇧", "Flag of United Kingdom", "پرچم بریتانیا", "uk britain flag"),
    item("🇩🇪", "Flag of Germany", "پرچم آلمان", "germany flag"),
    item("🇫🇷", "Flag of France", "پرچم فرانسه", "france flag"),
    item("🇯🇵", "Flag of Japan", "پرچم ژاپن", "japan flag"),
    item("🇹🇷", "Flag of Turkey", "پرچم ترکیه", "turkey flag"),
    item("🇨🇦", "Flag of Canada", "پرچم کانادا", "canada flag"),
    item("🇧🇷", "Flag of Brazil", "پرچم برزیل", "brazil flag"),
    item("🇮🇳", "Flag of India", "پرچم هند", "india flag"),
  ],
};

/** Flat list of all Unicode emojis in category order. */
export const ALL_UNICODE_EMOJIS: UnicodeEmoji[] = UNICODE_CATEGORY_IDS.flatMap(
  (id) => UNICODE_EMOJIS[id as Exclude<EmojiCategoryId, "recent" | "server">]
);

function normalize(value: string): string {
  return value.toLocaleLowerCase().replace(/[\u200c\s]+/g, " ").trim();
}

/** Search by localized name, keywords or the raw emoji sequence. */
export function searchUnicodeEmojis(query: string, limit = 60): UnicodeEmoji[] {
  const q = normalize(query);
  if (!q) return [];
  const tokens = q.split(" ").filter(Boolean);
  const scored: { item: UnicodeEmoji; score: number; index: number }[] = [];
  ALL_UNICODE_EMOJIS.forEach((item, index) => {
    if (item.e === query.trim()) {
      scored.push({ item, score: 0, index });
      return;
    }
    const hayEn = normalize(item.en);
    const hayFa = normalize(item.fa);
    const hayKw = normalize(item.kw);
    let score = -1;
    if (hayEn === q || hayFa === q || hayKw === q) score = 1;
    else if (hayEn.startsWith(q) || hayFa.startsWith(q) || hayKw.startsWith(q)) score = 2;
    else {
      const hay = `${hayEn} ${hayFa} ${hayKw} ${item.e}`;
      if (tokens.every((tok) => hay.includes(tok))) score = 3;
    }
    if (score >= 0) scored.push({ item, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.item);
}

export function findUnicodeEmoji(e: string): UnicodeEmoji | undefined {
  return ALL_UNICODE_EMOJIS.find((x) => x.e === e);
}
