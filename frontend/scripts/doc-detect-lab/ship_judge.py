"""python ship_judge.py <judge with the eye.json> <judge without.json>: writes public/vendor/opencv/doc-model.js"""
import json,sys,os
r3=lambda a:[r3(x) for x in a] if isinstance(a,list) else round(a,3); g=lambda p:json.dumps({k:r3(v) for k,v in json.load(open(p)).items()},separators=(",",":"))
open(os.path.join(os.path.dirname(os.path.abspath(__file__)),"..","..")+"/public/vendor/opencv/doc-model.js","w",encoding="utf-8",newline="\n").write("""/*
 * The learnt judge of the paper finder (doc-finder.js, judge): two tiny networks
 * that say how surely an outline is the paper meant, from the numbers that
 * features() gives, in that order. eye: with what the eye (doc-eye.onnx) sees;
 * plain: from measurements alone, for when the eye couldn't be loaded. Trained
 * 2026-12-26 on several thousand made and real pictures with known corners.
 */
(function (root) {
  var models = {
    eye: """+g(sys.argv[1])+""",
    plain: """+g(sys.argv[2])+""",
  };
  if (typeof module === "object" && module.exports) module.exports = models;
  root.docModel = models;
})(typeof self !== "undefined" ? self : this);
""")
