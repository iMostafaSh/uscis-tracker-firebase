HOW TO INSTALL (Start Bootstrap New Age)

1) Copy these files to your 'public/' folder (same level as index.html):
   - privacy-policy.html
   - terms.html
   - about.html
   - contact.html

2) Update your header in index.html (inside the <nav id="mainNav"> ... ) -> replace the <ul> with this:

<ul class="navbar-nav ms-auto me-4 my-3 my-lg-0">
  <li class="nav-item"><a class="nav-link me-lg-3" href="/">Home</a></li>
  <li class="nav-item"><a class="nav-link me-lg-3" href="/privacy-policy">Privacy</a></li>
  <li class="nav-item"><a class="nav-link me-lg-3" href="/terms">Terms</a></li>
  <li class="nav-item"><a class="nav-link me-lg-3" href="/about">About</a></li>
  <li class="nav-item"><a class="nav-link me-lg-3" href="/contact">Contact</a></li>
</ul>

(Optional) Change brand text to "Status Tracker" and add logo:

<a class="navbar-brand fw-bold d-flex align-items-center" href="/">
  <img style="width:28px;height:28px;border-radius:6px;margin-right:.5rem;object-fit:contain;" src="https://firebasestorage.googleapis.com/v0/b/case-tracker-e0caa.firebasestorage.app/o/StatusTracker%2FImages%2Fapp_logo.png?alt=media&token=20f3febd-b4bb-45c0-95e9-c01de2a16a23" alt="Status Tracker logo" />
  <span>Status Tracker</span>
</a>

3) Deploy only hosting:
   firebase deploy --only hosting

These pages reuse your theme's CSS/JS (css/styles.css, js/scripts.js).
