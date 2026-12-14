/**
 * The fictional world: people, sites, vendors and project names. Nothing here is a real person,
 * company or production value. Planted pools (values a question asks for) and filler pools
 * (shared vocabulary) are disjoint, so a planted value can only ever occur where it was planted.
 */

/** 24 fictional people. */
export const PEOPLE = [
  'Alex Rivera',
  'Jordan Lee',
  'Priya Nair',
  'Sam Okafor',
  'Taylor Brooks',
  'Morgan Patel',
  'Casey Nguyen',
  'Riley Haddad',
  'Jamie Kowalski',
  'Avery Mensah',
  'Quinn Delgado',
  'Harper Lindqvist',
  'Rowan Achebe',
  'Elliot Moreau',
  'Skyler Tanaka',
  'Dana Fitzgerald',
  'Reese Oyelaran',
  'Parker Silva',
  'Hayden Novak',
  'Emerson Castillo',
  'Finley Abara',
  'Sasha Ivanova',
  'Blake Romano',
  'Kendall Osei',
] as const;

export const SITES = [
  'Northgate depot',
  'Riverside warehouse',
  'Harbour Road site',
  'Eastfield hub',
  'Westbrook yard',
  'Southmere office',
  'Kingsway store',
  'Millbank annex',
] as const;

export const REGIONS = ['North', 'Coastal', 'Inland', 'Metro'] as const;

/** Filler vendors: mentioned anywhere, never a planted answer. */
export const FILLER_VENDORS = [
  'Ostrander Supply',
  'Pellam Freight',
  'Quarrytown Print',
  'Vantry Cleaning',
  'Moxley Facilities',
  'Tarrow Security',
  'Dunmore Catering',
  'Halvery Hire',
] as const;

/** Planted vendor names are prefix + suffix; no prefix occurs in any filler text. */
export const PLANTED_VENDOR_PREFIXES = [
  'Brightwater',
  'Cobaltline',
  'Elmsworth',
  'Fernhollow',
  'Glenrock',
  'Hazelmere',
  'Ironbark',
  'Juniper Vale',
  'Kelderby',
  'Lanternfield',
  'Marrowby',
  'Northwind Arc',
  'Oakhallow',
  'Pinecrest Row',
  'Quillfeather',
  'Redfern Lane',
  'Saltmarsh',
  'Thistledown',
  'Umberfield',
  'Velvetmoor',
  'Willowgate',
  'Yarrowby',
  'Zephyrine',
  'Ashcombe',
] as const;

export const PLANTED_VENDOR_SUFFIXES = [
  'Logistics',
  'Fitouts',
  'Staffing',
  'Analytics',
  'Packaging',
  'Electrical',
  'Couriers',
  'Software',
  'Signage',
  'Joinery',
] as const;

/** Subject codenames are adjective + noun ("Amber Kestrel"); filler never uses this form. */
export const CODENAME_ADJECTIVES = [
  'Amber',
  'Silver',
  'Copper',
  'Cedar',
  'Indigo',
  'Scarlet',
  'Granite',
  'Saffron',
  'Cobalt',
  'Ivory',
  'Jade',
  'Onyx',
  'Russet',
  'Slate',
  'Teal',
  'Umber',
  'Violet',
  'Ochre',
  'Pewter',
  'Sable',
] as const;

export const CODENAME_NOUNS = [
  'Kestrel',
  'Heron',
  'Lantern',
  'Harbour',
  'Meadow',
  'Falcon',
  'Orchard',
  'Beacon',
  'Compass',
  'Thicket',
  'Quarry',
  'Summit',
  'Pelican',
  'Bramble',
  'Starling',
  'Marlin',
  'Osprey',
  'Ridge',
  'Sparrow',
  'Tundra',
] as const;

/** What a subject codename names (the thing a budget or decision is about). */
export const SUBJECT_KINDS = [
  'fit-out',
  'rollout',
  'migration',
  'pilot',
  'refresh',
  'expansion',
  'tender',
  'upgrade',
] as const;

/** Filler workstreams: shared vocabulary across every series. */
export const FILLER_PROJECTS = [
  'the dock resurfacing',
  'the rostering tool trial',
  'the forklift recertification',
  'the loading bay lighting',
  'the stocktake reconciliation',
  'the customer callback queue',
  'the onboarding checklist refresh',
  'the fleet servicing schedule',
  'the returns process review',
  'the shared drive tidy-up',
] as const;

export const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
