// The data behind `seed-listings.ts`. Photos are the sample assets Cloudinary
// puts in every new account; where none fits, a simple drawing made for this
// project is uploaded instead.

export type SampleImage = { cloudinaryId: string } | { svg: string };

export interface SampleListing {
  /** Fixes the document _id: changing it adds a second listing. */
  key: string;
  category: string;
  title: string;
  description: string;
  priceTaka: number;
  condition: 'new' | 'like-new' | 'used' | 'refurbished';
  location: string;
  daysAgo: number;
  featured?: boolean;
  image: SampleImage;
}

const photo = (cloudinaryId: string): SampleImage => ({ cloudinaryId });

const drawing = (background: string, shapes: string): SampleImage => ({
  svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 400 300"><rect width="400" height="300" fill="${background}"/><ellipse cx="200" cy="252" rx="130" ry="12" fill="#000" opacity="0.08"/>${shapes}</svg>`,
});

export const samples: SampleListing[] = [
  {
    key: 'dining-chair',
    category: 'home-and-living',
    title: 'Grey upholstered dining chair with oak legs',
    description:
      'Padded grey fabric seat and back on solid oak legs. Used at a dining table for a few months, with no stains or wobble. Pickup preferred.',
    priceTaka: 3200,
    condition: 'like-new',
    location: 'Uttara, Dhaka',
    daysAgo: 1,
    featured: true,
    image: photo('samples/chair'),
  },
  {
    key: 'mustard-armchair',
    category: 'home-and-living',
    title: 'Mustard velvet armchair',
    description:
      'Deep, comfortable armchair in mustard velvet. Cushions are firm and the fabric is clean; one small scuff on the back leg.',
    priceTaka: 8500,
    condition: 'used',
    location: 'Banani, Dhaka',
    daysAgo: 6,
    image: photo('samples/chair-and-coffee-table'),
  },
  {
    key: 'pour-over-coffee-set',
    category: 'home-and-living',
    title: 'Pour-over coffee set with manual grinder',
    description:
      'Glass dripper and carafe, gooseneck kettle and a wooden hand grinder. Everything a home brewer needs, washed and ready to use.',
    priceTaka: 4500,
    condition: 'used',
    location: 'Dhanmondi, Dhaka',
    daysAgo: 3,
    featured: true,
    image: photo('samples/coffee'),
  },
  {
    key: 'spice-storage-trays',
    category: 'home-and-living',
    title: 'Kitchen spice tray set with scoops',
    description:
      'Stackable spice trays with metal scoops, bought for a shop display and barely used. Trays only; spices are not included.',
    priceTaka: 1200,
    condition: 'like-new',
    location: 'Chawkbazar, Chattogram',
    daysAgo: 12,
    image: photo('samples/food/spices'),
  },
  {
    key: 'leather-satchel',
    category: 'fashion-and-clothing',
    title: 'Tan leather satchel with canvas front',
    description:
      'Genuine leather office satchel that fits a 14-inch laptop, with two buckled front straps. Light creasing adds to the look.',
    priceTaka: 3800,
    condition: 'used',
    location: 'Gulshan, Dhaka',
    daysAgo: 2,
    featured: true,
    image: photo('samples/ecommerce/leather-bag-gray'),
  },
  {
    key: 'retro-sneakers',
    category: 'fashion-and-clothing',
    title: 'Retro cushioned sneakers, size 42',
    description:
      'White and tan retro sneakers with an air-cushioned sole, size EU 42. Worn twice indoors, comes without the box.',
    priceTaka: 5200,
    condition: 'like-new',
    location: 'Mirpur, Dhaka',
    daysAgo: 4,
    featured: true,
    image: photo('samples/shoe'),
  },
  {
    key: 'white-trainers',
    category: 'fashion-and-clothing',
    title: 'White lightweight trainers, size 40',
    description:
      'Brand new breathable white trainers, size EU 40. Bought in the wrong size and never worn outside.',
    priceTaka: 2200,
    condition: 'new',
    location: 'Zindabazar, Sylhet',
    daysAgo: 9,
    image: photo('cld-sample-5'),
  },
  {
    key: 'travel-accessory-bundle',
    category: 'fashion-and-clothing',
    title: 'Weekend travel bundle: bag, shoes and accessories',
    description:
      'Leather crossbody bag, canvas shoes size 41, striped t-shirt, sunglasses and a passport wallet, sold together as one set.',
    priceTaka: 4200,
    condition: 'used',
    location: 'Khulshi, Chattogram',
    daysAgo: 15,
    image: photo('samples/ecommerce/accessories-bag'),
  },
  {
    key: 'analog-chronograph',
    category: 'jewellery-and-ornaments',
    title: 'Chronograph watch with brown leather strap',
    description:
      'Black dial chronograph on a stitched brown leather strap. Keeps accurate time, new battery fitted, faint marks on the case.',
    priceTaka: 6500,
    condition: 'used',
    location: 'Bashundhara, Dhaka',
    daysAgo: 2,
    featured: true,
    image: photo('samples/ecommerce/analog-classic'),
  },
  {
    key: 'city-bicycle',
    category: 'sports-and-outdoors',
    title: 'Red city bicycle, 26-inch',
    description:
      'Comfortable city bicycle with a rear rack and working gears. Recently serviced, tyres and brake pads in good shape.',
    priceTaka: 9800,
    condition: 'used',
    location: 'Mohammadpur, Dhaka',
    daysAgo: 5,
    featured: true,
    image: photo('samples/bike'),
  },
  {
    key: 'running-shoes',
    category: 'sports-and-outdoors',
    title: 'Purple running shoes, size 39',
    description:
      'Light mesh running shoes with a cushioned heel, size EU 39. Used for a short jogging season and cleaned.',
    priceTaka: 1800,
    condition: 'used',
    location: 'Rajshahi Sadar, Rajshahi',
    daysAgo: 11,
    image: photo('samples/ecommerce/shoes'),
  },
  {
    key: 'desk-stationery-set',
    category: 'books-and-stationery',
    title: 'Minimal desk set: notebook, pen and mug',
    description:
      'Unused dotted notebook, metal pen and a white ceramic mug for a tidy study desk. A small gift-ready bundle.',
    priceTaka: 650,
    condition: 'new',
    location: 'Farmgate, Dhaka',
    daysAgo: 7,
    image: photo('samples/cup-on-a-table'),
  },
  {
    key: 'programming-book-stack',
    category: 'books-and-stationery',
    title: 'Set of four programming books',
    description:
      'Four introductory programming and data structure books for university courses. Some highlighting, all pages intact.',
    priceTaka: 1400,
    condition: 'used',
    location: 'Ashulia, Dhaka',
    daysAgo: 8,
    featured: true,
    image: drawing(
      '#eef2f7',
      '<rect x="90" y="210" width="220" height="38" rx="4" fill="#2f6f5e"/><rect x="105" y="172" width="200" height="38" rx="4" fill="#c7533a"/><rect x="85" y="134" width="210" height="38" rx="4" fill="#31456a"/><rect x="112" y="98" width="180" height="36" rx="4" fill="#e0a526"/><g fill="#fff" opacity="0.7"><rect x="112" y="224" width="90" height="8"/><rect x="127" y="186" width="70" height="8"/><rect x="107" y="148" width="100" height="8"/><rect x="134" y="112" width="60" height="8"/></g>',
    ),
  },
  {
    key: 'wireless-headphones',
    category: 'electronics-and-gadgets',
    title: 'Wireless over-ear headphones',
    description:
      'Bluetooth over-ear headphones with soft cushions and about 25 hours of battery. Includes the charging cable.',
    priceTaka: 3500,
    condition: 'like-new',
    location: 'Dhanmondi, Dhaka',
    daysAgo: 1,
    featured: true,
    image: drawing(
      '#e8f1ef',
      '<path d="M112 170c0-118 176-118 176 0" fill="none" stroke="#22303c" stroke-width="16" stroke-linecap="round"/><rect x="92" y="150" width="50" height="92" rx="22" fill="#22303c"/><rect x="258" y="150" width="50" height="92" rx="22" fill="#22303c"/><rect x="130" y="160" width="20" height="72" rx="10" fill="#4f6272"/><rect x="250" y="160" width="20" height="72" rx="10" fill="#4f6272"/>',
    ),
  },
  {
    key: 'mechanical-keyboard',
    category: 'electronics-and-gadgets',
    title: 'Compact mechanical keyboard',
    description:
      'Tenkeyless mechanical keyboard with tactile switches and white backlight. All keys tested; USB cable included.',
    priceTaka: 2800,
    condition: 'used',
    location: 'Sylhet Sadar, Sylhet',
    daysAgo: 10,
    image: drawing(
      '#f1eef7',
      '<rect x="50" y="130" width="300" height="112" rx="12" fill="#2b2f3a"/><g stroke="#e9e9f0" stroke-width="18" stroke-linecap="square"><path d="M70 152h260" stroke-dasharray="12 11"/><path d="M70 178h260" stroke-dasharray="12 11" stroke-dashoffset="6"/><path d="M70 204h260" stroke-dasharray="12 11"/></g><path d="M130 228h140" stroke="#8fd3c1" stroke-width="12"/>',
    ),
  },
  {
    key: 'refurbished-smartphone',
    category: 'electronics-and-gadgets',
    title: 'Refurbished smartphone, 128 GB',
    description:
      'Professionally refurbished 6.4-inch smartphone with 128 GB storage and a new battery. Charger included, no box.',
    priceTaka: 14500,
    condition: 'refurbished',
    location: 'Uttara, Dhaka',
    daysAgo: 13,
    image: drawing(
      '#eaf0fb',
      '<rect x="140" y="40" width="120" height="208" rx="20" fill="#1d2430"/><rect x="148" y="52" width="104" height="184" rx="10" fill="#5b8def"/><path d="M148 180l40-46 30 32 16-16 18 22v54a10 10 0 01-10 10h-84a10 10 0 01-10-10z" fill="#2f5fbf"/><circle cx="222" cy="92" r="14" fill="#ffd36b"/><rect x="182" y="44" width="36" height="5" rx="2" fill="#4a5366"/>',
    ),
  },
  {
    key: 'skincare-set',
    category: 'beauty-and-personal-care',
    title: 'Daily skincare set, sealed',
    description:
      'Cleanser, serum and moisturiser for daily use, all sealed and unopened with long expiry dates.',
    priceTaka: 1650,
    condition: 'new',
    location: 'Gulshan, Dhaka',
    daysAgo: 4,
    image: drawing(
      '#fbeeee',
      '<rect x="105" y="120" width="62" height="128" rx="14" fill="#e59a8c"/><rect x="120" y="94" width="32" height="28" rx="4" fill="#7b4b45"/><rect x="180" y="150" width="46" height="98" rx="12" fill="#8fbfae"/><rect x="194" y="112" width="18" height="40" rx="6" fill="#355e53"/><rect x="238" y="186" width="78" height="62" rx="14" fill="#f3d8a2"/><rect x="236" y="168" width="82" height="22" rx="8" fill="#a98442"/><g fill="#fff" opacity="0.75"><rect x="118" y="165" width="36" height="44" rx="4"/><rect x="188" y="180" width="30" height="34" rx="4"/></g>',
    ),
  },
  {
    key: 'hair-dryer',
    category: 'beauty-and-personal-care',
    title: 'Ionic hair dryer with concentrator nozzle',
    description:
      'Two heat and speed settings with a cool shot button. Works perfectly; used occasionally for a year.',
    priceTaka: 1100,
    condition: 'used',
    location: 'Agrabad, Chattogram',
    daysAgo: 16,
    image: drawing(
      '#eef7f4',
      '<rect x="96" y="92" width="190" height="80" rx="40" fill="#7c5cbf"/><rect x="274" y="106" width="44" height="52" rx="6" fill="#3f2d66"/><path d="M156 164h52l-10 84h-40z" fill="#5a3f95"/><circle cx="138" cy="132" r="24" fill="#c9b7ee"/><rect x="170" y="184" width="14" height="28" rx="6" fill="#c9b7ee"/>',
    ),
  },
  {
    key: 'wooden-building-blocks',
    category: 'toys-and-baby-products',
    title: 'Wooden building blocks for toddlers',
    description:
      'Brightly painted wooden blocks with rounded edges, suitable from 18 months. Washed and complete.',
    priceTaka: 750,
    condition: 'like-new',
    location: 'Mirpur, Dhaka',
    daysAgo: 3,
    image: drawing(
      '#fff6e2',
      '<rect x="96" y="180" width="68" height="68" rx="8" fill="#e5533d"/><rect x="170" y="180" width="68" height="68" rx="8" fill="#2f80c2"/><rect x="244" y="180" width="68" height="68" rx="8" fill="#3da35d"/><rect x="132" y="108" width="68" height="68" rx="8" fill="#f2b134"/><path d="M208 176l36-68 36 68z" fill="#8e5bb5"/><circle cx="166" cy="142" r="18" fill="#fff" opacity="0.8"/><rect x="190" y="200" width="28" height="28" fill="#fff" opacity="0.8"/>',
    ),
  },
  {
    key: 'stacking-rings',
    category: 'toys-and-baby-products',
    title: 'Rainbow stacking ring toy',
    description:
      'Classic stacking rings that help with colour and size sorting. Clean, smooth and from a smoke-free home.',
    priceTaka: 450,
    condition: 'used',
    location: 'Barishal Sadar, Barishal',
    daysAgo: 14,
    image: drawing(
      '#eef4ff',
      '<rect x="193" y="64" width="14" height="180" rx="7" fill="#c99a63"/><rect x="108" y="214" width="184" height="34" rx="17" fill="#e5533d"/><rect x="124" y="180" width="152" height="34" rx="17" fill="#f2b134"/><rect x="140" y="146" width="120" height="34" rx="17" fill="#3da35d"/><rect x="156" y="112" width="88" height="34" rx="17" fill="#2f80c2"/><circle cx="200" cy="80" r="24" fill="#8e5bb5"/>',
    ),
  },
];
