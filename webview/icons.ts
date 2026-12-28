const svg = (body: string) =>
  `<svg class="ic" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

/** The Git Spirit mark: VS Code's Source Control mark (the source-control codicon, CC BY 4.0), as media/view-icon.svg. */
const mark = `<svg class="ic" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M21 8.25C21 6.1815 19.3185 4.5 17.25 4.5C15.1815 4.5 13.5 6.1815 13.5 8.25C13.5 10.023 14.739 11.5035 16.395 11.892C16.116 12.819 15.2655 13.5 14.25 13.5H9.75C8.9025 13.5 8.1285 13.7925 7.5 14.268V7.4235C9.21 7.0755 10.5 5.5605 10.5 3.75C10.5 1.6815 8.8185 0 6.75 0C4.6815 0 3 1.6815 3 3.75C3 5.562 4.29 7.0755 6 7.4235V16.575C4.29 16.923 3 18.438 3 20.2485C3 22.317 4.6815 23.9985 6.75 23.9985C8.8185 23.9985 10.5 22.317 10.5 20.2485C10.5 18.4755 9.261 16.995 7.605 16.6065C7.884 15.6795 8.7345 14.9985 9.75 14.9985H14.25C16.0845 14.9985 17.61 13.6725 17.931 11.9295C19.674 11.607 21 10.0845 21 8.25ZM4.5 3.75C4.5 2.5095 5.5095 1.5 6.75 1.5C7.9905 1.5 9 2.5095 9 3.75C9 4.9905 7.9905 6 6.75 6C5.5095 6 4.5 4.9905 4.5 3.75ZM9 20.25C9 21.4905 7.9905 22.5 6.75 22.5C5.5095 22.5 4.5 21.4905 4.5 20.25C4.5 19.0095 5.5095 18 6.75 18C7.9905 18 9 19.0095 9 20.25ZM17.25 10.5C16.0095 10.5 15 9.4905 15 8.25C15 7.0095 16.0095 6 17.25 6C18.4905 6 19.5 7.0095 19.5 8.25C19.5 9.4905 18.4905 10.5 17.25 10.5Z"/></svg>`;

/** The log tab's icon (media/tab.svg): the mark with the branch in red and its line in blue, in any theme. */
const markColor = `<svg class="ic" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke-width="1.5" stroke-linecap="round"><path d="M17.25 11.25C17.25 12.9 15.9 14.25 14.25 14.25H9.75C8.1 14.25 6.75 15.6 6.75 17.25" stroke="#f05252"/><circle cx="17.25" cy="8.25" r="3" stroke="#f05252"/><path d="M6.75 6.75V17.25" stroke="#3b82f6"/><circle cx="6.75" cy="3.75" r="3" stroke="#3b82f6"/><circle cx="6.75" cy="20.25" r="3" stroke="#3b82f6"/></svg>`;

export const icons = {
  mark,
  markColor,
  search: svg('<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>'),
  chevronRight: svg('<path d="m6 4 4 4-4 4"/>'),
  chevronDown: svg('<path d="m4 6 4 4 4-4"/>'),
  refresh: svg('<path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.8M13.2 2.6v2.6h-2.6"/>'),
  fetch: svg('<path d="M4.5 10.5a3 3 0 0 1 .3-6 4 4 0 0 1 7.6 1.2 2.5 2.5 0 0 1-.4 4.8"/><path d="M8 7.5v6M6 11.5l2 2 2-2"/>'),
  pull: svg('<path d="M8 2.5v9M4.5 8 8 11.5 11.5 8M3 13.5h10"/>'),
  push: svg('<path d="M8 13.5v-9M4.5 8 8 4.5 11.5 8M3 2.5h10"/>'),
  collapse: svg('<path d="m4.5 2.5 3.5 3.5 3.5-3.5M4.5 13.5 8 10l3.5 3.5"/>'),
  close: svg('<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>'),
  folder: svg('<path d="M1.8 4.2c0-.6.4-1 1-1h3l1.4 1.5h6c.6 0 1 .4 1 1v6.6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z"/>'),
  pin: svg('<path d="M9.8 2.2 13.8 6.2 11.6 7.1 9 9.7l-.3 3-5.4-5.4 3-.3 2.6-2.6z"/><path d="m5.8 10.2-3.3 3.3"/>'),
  /** Fetch Tags (Force): a tag with an arrow down. */
  fetchTags: svg('<path d="M1.5 2.5v3.8l5 5 4.6-4.6-5-5H2.5a1 1 0 0 0-1 1z"/><circle cx="4.2" cy="4.7" r=".9"/><path d="M12.5 8v6M10.5 12l2 2 2-2"/>'),
  tag: svg('<path d="M2.5 3.5v4.3l5.7 5.7 5.3-5.3-5.7-5.7H3.5a1 1 0 0 0-1 1z"/><circle cx="5.6" cy="5.6" r="1"/>'),
  cloud: svg('<path d="M4.5 12.5a3 3 0 0 1-.2-6 4 4 0 0 1 7.6 1.1 2.5 2.5 0 0 1-.4 4.9z"/>'),
  branchAdd: svg('<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="10.5" cy="4.5" r="1.5"/><path d="M4.5 5v6M10.5 6c0 2.5-6 2-6 4.5M12.5 9.5v5M10 12h5"/>'),
  filter: svg('<path d="M2.5 3.5h11L9.2 8.5v4.5l-2.4-1.2V8.5z"/>'),
  /** GitHub Actions runs: a play button in a circle. */
  actions: svg('<circle cx="8" cy="8" r="5.8"/><path d="M6.6 5.6v4.8L10.4 8z"/>'),
  /** Reveal in Explorer View: a file with an arrow pointing into it, as VS Code's go-to-file. */
  reveal: svg('<path d="M9.5 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5z"/><path d="M9.5 1.5V5H13"/><path d="M5.5 10h4M8 7.5 10.5 10 8 12.5"/>'),
  /** A local branch with no upstream: a cloud with an arrow up, as VS Code's Publish Branch (cloud-upload). */
  publish: svg('<path d="M4.5 11.5a3 3 0 0 1 .3-6 4 4 0 0 1 7.6 1.2 2.5 2.5 0 0 1-.4 4.8"/><path d="M8 13.5v-5M6 10.5l2-2 2 2"/>'),
  globe: svg('<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c-2.2 2.4-2.2 9.6 0 12M8 2c2.2 2.4 2.2 9.6 0 12"/>'),
  /** A stash entry: a box with a lid, as VS Code's archive codicon. */
  stash: svg('<path d="M2 3.5h12v2.5H2z"/><path d="M3 6v6.5h10V6M6.5 8.5h3"/>'),
  eye: svg('<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'),
};
