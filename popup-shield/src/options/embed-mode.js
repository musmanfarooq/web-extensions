// Runs in <head>, before anything is drawn: options.html?embed is the compact
// version shown inside the toolbar panel.
'use strict';
if (new URLSearchParams(location.search).has('embed')) {
  document.documentElement.classList.add('embed');
}
