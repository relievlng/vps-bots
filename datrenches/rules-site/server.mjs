// Da Trenches server rules (main bot page, purple). Rewritten from the rulebook doc the owner sent on 2026-12-08.
export default {
  slug: 'server',
  theme: 'purple',
  title: 'Da Trenches Server Rules',
  search: 'The server rules page for the Da Trenches roleplay city, styled like its Discord bot cards in dark grey and purple. Players read 24 numbered sections of rules, from RDM, VDM and metagaming to scamming, robberies and green zones, search them and jump between sections. Also known as the rulebook, RP rules or FiveM server rules.',
  heroIcon: 'heart',
  h1: 'Server rules',
  lead: 'Everyone who enters the city has to read, understand and follow these rules. Not knowing a rule is no excuse, and staff punish based on how serious the offense is.',
  diff: 'Violations may result in: COMSERV • KICK • BAN • BLACKLIST',
  other: { key: 'faction', label: 'Faction rules', icon: 'flag' },
  sections: [
    {
      id: 'general', short: 'General', title: 'General server rules', icon: 'file',
      rules: [
        { label: '18+ only', text: 'Every player must be **18 or older**.', penalty: 'Underage = **permanent removal**' },
        { label: 'Microphone', text: 'A working mic is required. Da Trenches is a strict voice roleplay server.' },
        { label: 'Clipping', text: 'Keep clipping software running at all times. A report needs at least **2 minutes** of POV leading up to the incident. No clip, no staff help.' },
        { label: 'Combat clips', text: 'Your clipping software must stay on during every fight.' },
        { label: 'Real money trading', text: 'Trading in-game items for real money, outside goods or designs is not allowed under CFX licensing rules.' },
        { label: 'Streaming', text: 'Follow Twitch\'s Terms of Service and any streaming guidelines that apply.' },
        { label: 'Privacy', text: 'No leaking, threatening, doxxing or exposing anyone\'s personal information, players or staff.' },
        { label: 'Harassment', text: 'No targeting, intimidating or harassing people outside of RP.' },
        { label: 'Impersonation', text: 'Don\'t pretend to be the owners, staff or government workers.', penalty: 'Impersonation = **permanent ban**' },
        { label: 'Respect', text: 'Harassment, discrimination or disrespect toward women is not tolerated.' },
        { label: 'Cheating', text: 'No third-party cheats, unauthorized mods or software that gives you an unfair advantage.' },
        { label: 'Graphics', text: '“100K or Die” and “No Props” graphics packs are not allowed.' },
      ],
    },
    {
      id: 'terms', short: 'City terms', title: 'Roleplay terms', icon: 'chat',
      intro: 'Keep every conversation in the city immersive: say the city term instead of the real one.',
      tableFirst: true,
      table: {
        id: 'city-terms', caption: 'Say this in the city',
        head: ['Real term', 'City term'],
        rows: [
          ['Server restart', 'Storm'],
          ['Character ID', 'Lucky number'],
          ['Streaming', 'Eyes on'],
          ['F8', 'Taking a nap / Fly out'],
          ['Keybind', 'Muscle memory'],
          ['Voided scene', 'Bad dream'],
          ['Crashed', 'Head popped'],
          ['Screen', 'Eyes'],
          ['Modder', 'Wizard'],
          ['Jump', 'Have a spider'],
          ['Queue', 'Train'],
          ['Voice chat', 'Cough drop / Voice box'],
          ['Lag', 'Headache'],
        ],
      },
    },
    {
      id: 'characters', short: 'Characters', title: 'Character standards', icon: 'id',
      rules: [
        'Characters must be realistic, immersive and fit for roleplay.',
        'No celebrity impersonation.',
        'No unrealistic outfits or looks, such as 100K drip, floating masks, no-hands glitches and similar exploits.',
        'Characters must be properly built and presented. No meme peds and no half-finished characters.',
        'Follow the whitelisted and blacklisted surname lists.',
      ],
    },
    {
      id: 'reports', short: 'Reports', title: 'Reports and reimbursements', icon: 'report',
      groups: [
        {
          sub: 'Reports',
          rules: [
            'Every report needs a clip of at least **2 minutes** with full audio.',
            'Your clipping software must always be on.',
            'Reports must be clear and detailed, with enough evidence to back them up.',
            'Vague or incomplete reports can be denied.',
            'No revenge reports and no report spam.',
            'Staff may teleport players to an admin sit to investigate.',
            'False reports can be punished.',
          ],
        },
        {
          sub: 'Reimbursement requests',
          intro: 'Every request needs a video clip of at least **2 minutes** showing:',
          rules: [
            'Footage from before and after that shows what you had.',
            'Clear footage of which items are now missing.',
            'Proof that the items disappeared or no longer show in your inventory.',
            'Footage that clearly confirms what is missing.',
            { kind: 'note', text: '**Screenshots alone are not accepted.** Unclear, incomplete or weak evidence can get a request denied.' },
          ],
        },
      ],
    },
    {
      id: 'rdm', short: 'RDM', title: 'RDM (random deathmatch)', icon: 'gun',
      rules: [
        'Have at least **2 minutes** of RP before you turn hostile.',
        'No revenge RDM.',
        'Don\'t kill on-duty government workers. PD isn\'t covered by this protection, but killing officers without a proper RP scene is punished.',
        'Guns should add to roleplay, not replace it.',
        'Mass RDM can get you **permanently banned**.',
      ],
    },
    {
      id: 'vdm', short: 'VDM', title: 'VDM (vehicle deathmatch)', icon: 'car',
      rules: [
        'Using a vehicle on purpose to hurt or kill another player is VDM.',
        'No repeated ramming, and no using vehicles as weapons against players.',
        'It still counts as VDM if the victim survives.',
      ],
    },
    {
      id: 'metagaming', short: 'Metagaming', title: 'Metagaming', icon: 'globe',
      rules: [
        'Don\'t use Discord to communicate for RP.',
        'No stream sniping, and no using outside information to get an advantage in game.',
        'Don\'t use player IDs or overhead info to identify people.',
        'OOC information, like recognizing someone\'s voice outside of RP, can\'t shape your in-character choices.',
        { kind: 'note', text: '**Character kill (CK):** once a character is CK\'d, you start over. All progress, items and story possessions tied to that character are gone, and you can\'t reuse its identity.' },
      ],
    },
    {
      id: 'crr', short: 'CRR', title: 'Character recovery rule (CRR)', icon: 'clock',
      rules: [
        'After being downed, wait **30 minutes** before going back to the scene.',
        'Breaking the New Life Rule (NLR) is punished.',
        'You can\'t return to the same scene while you\'re recovering.',
        'You don\'t remember the incident or your death unless it\'s brought back up in RP.',
      ],
    },
    {
      id: 'zero-tolerance', short: 'Zero tolerance', title: 'Zero tolerance', icon: 'noentry',
      intro: 'These are strictly banned and can get you removed from the community straight away:',
      rules: [
        'Sexual violence RP of any kind.',
        'Extremist, terrorist or mass-violence RP.',
        'Discrimination, hate speech or targeted harassment.',
        'Posting bodies on in-game social media.',
        'ERP (erotic roleplay) in public, or explicit content in the Da Trenches Discord.',
        'Suicide RP.',
        'Bodily fluid content or sounds.',
        'Animal abuse.',
        'Force RP.',
        'Violence against pregnant women.',
      ],
    },
    {
      id: 'fail-rp', short: 'Fail RP', title: 'Fail RP', icon: 'cross',
      intro: 'These all count as fail RP:',
      rules: [
        'Breaking character to complain about the rules in the middle of a scene.',
        'Deliberately disrupting the flow of RP.',
        'Saying things like “Stop VDMing me”, “I\'m clipping this” or “You\'re getting banned”.',
        'OOC interruptions during an active scene.',
        'Stopping or refusing to carry on a scene because you think it\'s invalid.',
        { kind: 'note', text: '**Even if you think a scene breaks the rules,** keep roleplaying it properly and report it afterwards.' },
      ],
    },
    {
      id: 'combat-logging', short: 'Combat logging', title: 'Combat logging', icon: 'leave',
      rules: [
        'Don\'t leave the server to dodge an active RP situation or a punishment.',
        'Logging out to avoid RP or punishment can mean a **ban** and a longer comms sentence.',
        'Logging out during a police interaction can mean an **inventory wipe** and comms.',
        'Using a crash or F8 quit to escape RP can mean comms.',
        'Moving items to avoid having them confiscated can mean an **inventory wipe** and comms. Serious cases can be a **CK**.',
      ],
    },
    {
      id: 'ooc', short: 'OOC conduct', title: 'OOC and real-life conduct', icon: 'users',
      rules: [
        'No real-life threats or harassment.',
        'No doxxing or sharing personal information.',
        'Don\'t talk about real-life identities during RP.',
        'No harassment of any kind.',
        'No OOC toxicity toward anyone in the community.',
        'Stay in character while you\'re taking part in city RP.',
      ],
    },
    {
      id: 'exploits', short: 'Exploits', title: 'Exploiting and abuse', icon: 'wrench',
      rules: [
        'Don\'t abuse bugs or game mechanics that weren\'t meant to work that way.',
        'No emote clipping and no wall exploits.',
        'Report every duplication, money or item exploit **right away**.',
        'No AFK farming at illegal locations.',
        'No AFK trapping.',
      ],
    },
    {
      id: 'staff', short: 'Staff respect', title: 'Staff respect and community conduct', icon: 'crown',
      rules: [
        'Don\'t disrespect staff or disrupt RP during an admin sit.',
        'No advertising other servers, soliciting or poaching players.',
        'No OOC harassment of the server, the staff or the community.',
        '**Staff decisions are final.**',
      ],
    },
    {
      id: 'cheating', short: 'Cheating', title: 'Cheating and hacking', icon: 'terminal',
      rules: [
        'Any form of cheating is a **permanent ban**.',
        'Buying or knowingly using modded money or items is a **permanent ban**.',
        'Not reporting an exploit you found can be a **permanent ban**.',
      ],
    },
    {
      id: 'powergaming', short: 'Powergaming', title: 'Powergaming', icon: 'bolt',
      rules: [
        'Don\'t abuse game mechanics to get out of RP.',
        'Don\'t run into interiors to avoid active RP.',
        'No diving underwater or abusing scuba gear to escape the police.',
        'Don\'t force unrealistic outcomes on other players.',
      ],
    },
    {
      id: 'scamming', short: 'Scamming', title: 'Scamming', icon: 'coins',
      rules: [
        'No scamming inside green zones.',
        'There is **no maximum** on how much you can scam.',
        'You can\'t scam someone and kill them in the same scene.',
        'Donator gun scams are **not allowed**.',
        'If you\'re scammed in an illegal deal (drugs, non-donator guns or scam item sales), you have **24 hours** to retaliate against the person who did it.',
        'If you retaliate, it must end in a **CK**.',
        'You need a valid **2-minute** clip of the original scam that shows what led up to it.',
        'You also need a separate valid **2-minute** clip leading up to the retaliation kill.',
      ],
    },
    {
      id: 'robbery', short: 'Robbery', title: 'Robberies', icon: 'money',
      rules: [
        'Have at least **2 minutes** of RP before you start a robbery.',
        'You can\'t shoot someone and then try to rob them.',
        'AFK players can\'t be robbed unless RP had already started.',
        'Downed players and players on crutches count as incapacitated and can\'t be robbed.',
      ],
    },
    {
      id: 'factions', short: 'Factions & civilians', title: 'Faction and civilian interactions', icon: 'flag',
      rules: [
        'Faction members can\'t rob civilians unless the civilian is unwelcome on their block or is in an illegal deal with them, such as drug sales, non-donator gun sales or scam item sales.',
        'Civilians who choose to buy drugs from faction members do it at their own risk, and they may get scammed.',
        'Civilians can\'t keep driving into or spinning on gang blocks without a valid RP reason. Spinning a block for no reason counts as RDM.',
        'Gang members must tell a civilian to leave their block **3 times** before turning hostile.',
      ],
    },
    {
      id: 'ems', short: 'EMS', title: 'EMS', icon: 'plus',
      rules: [
        'Don\'t kill on-duty EMS.',
        'Don\'t block or get in the way of EMS calls.',
        'Don\'t disrespect or scam EMS.',
        'Don\'t steal EMS vehicles.',
        'Treat EMS as protected roleplay workers.',
      ],
    },
    {
      id: 'police', short: 'Police & property', title: 'Government property and police', icon: 'shield',
      rules: [
        'Don\'t steal PD vehicles or equipment.',
        'PD can confiscate donator guns.',
        'You can\'t shoot at PD unless officers escalate with lethal force first.',
        'No cop baiting, and no provoking police without a real RP reason.',
        'Keep police interactions realistic and under control.',
        'NITRP (no intent to RP) with PD can be a **ban**.',
      ],
    },
    {
      id: 'physics', short: 'Physics abuse', title: 'Game physics abuse', icon: 'gamepad',
      rules: [
        'No bunny hopping or movement exploits.',
        'No spam punching and no emote abuse.',
        'No unrealistic GTA-style driving.',
        'No superhuman or unrealistic civilian behavior.',
      ],
    },
    {
      id: 'crime', short: 'Crime & police', title: 'Crime and police engagement', icon: 'scale',
      rules: [
        'Don\'t shoot at PD during traffic stops.',
        'There must be valid RP before you escalate anything with the police.',
        'Kidnapping PD needs valid RP history, and you must have evidence if it\'s reported.',
        'Don\'t get into active PD scenes you weren\'t already part of.',
        'A friend being arrested isn\'t a valid reason to join a scene you weren\'t in.',
      ],
    },
    {
      id: 'green-zones', short: 'Green zones', title: 'Green zones', icon: 'shieldcheck',
      rules: [
        {
          text: 'No hostile activity and no banned interactions in these places:',
          chips: [
            'Hospitals', 'Police departments', 'Clothing stores (inside)', 'Player-owned businesses (open, inside)',
            'Banks (except major heists)', 'Casino', 'Gym (inside)', 'Clubs (when open)', 'Spawn areas', 'Official events',
            'Businesses (inside), even with no player running them, like barbershops and paintball', 'Legion Garage',
          ],
        },
      ],
    },
  ],
};
