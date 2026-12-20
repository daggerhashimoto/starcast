window.global = window.global || window;
window.process = window.process || {
  env: {},
  browser: true,
  versions: {},
  nextTick: function (fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    queueMicrotask(function () {
      fn.apply(null, args);
    });
  },
};
