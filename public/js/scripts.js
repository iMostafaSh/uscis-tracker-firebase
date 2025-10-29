/*!
* Start Bootstrap - New Age v6.0.7 (https://startbootstrap.com/theme/new-age)
* Copyright 2013-2023 Start Bootstrap
* Licensed under MIT (https://github.com/StartBootstrap/startbootstrap-new-age/blob/master/LICENSE)
*/
//
// Scripts
// 
// scripts.js

window.addEventListener('DOMContentLoaded', function () {
  // Activate Bootstrap scrollspy on the main nav element (if sections exist on the page)
  var mainNav = document.querySelector('#mainNav');
  if (mainNav && typeof bootstrap !== 'undefined' && bootstrap.ScrollSpy) {
    new bootstrap.ScrollSpy(document.body, {
      target: '#mainNav',
      offset: 74
    });
  }

  // Collapse responsive navbar when any nav-link is clicked (mobile)
  var navbarToggler = document.querySelector('.navbar-toggler');
  var responsiveNavItems = document.querySelectorAll('#navbarResponsive .nav-link');
  responsiveNavItems.forEach(function (item) {
    item.addEventListener('click', function () {
      if (navbarToggler && window.getComputedStyle(navbarToggler).display !== 'none') {
        navbarToggler.click();
      }
    });
  });

  // === Auto mark current page link as active in the header ===
  (function markActiveNav() {
    // Normalize path: remove trailing slash and /index.html
    function normalizePath(href) {
      try {
        if (!href) return '/';
        var url = new URL(href, window.location.origin);
        var p = url.pathname || '/';
        p = p.replace(/\/index\.html$/i, '/'); // treat /index.html as /
        p = p.replace(/\/$/, '');              // remove trailing /
        return p || '/';
      } catch (e) {
        return '/';
      }
    }

    var current = normalizePath(window.location.pathname);

    // If you are using "cleanUrls": false and navigate to /page.html,
    // this also matches links like /page (and vice versa) thanks to normalizePath.
    document.querySelectorAll('#mainNav .nav-link').forEach(function (a) {
      var hrefNorm = normalizePath(a.getAttribute('href'));
      if (hrefNorm === current) {
        a.classList.add('active');
        a.setAttribute('aria-current', 'page');
      } else {
        a.classList.remove('active');
        a.removeAttribute('aria-current');
      }
    });
  })();
});
