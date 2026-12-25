;; Puts the texts of $rows rows together, each out of a text of every part, and writes them one behind the other to $o. A part has three
;; numbers in $parts: the place of its offsets, what to add to them for the place of a text, and how far to go on after each row: 4, or 0
;; if the text is always the same. The end of each row goes to $ends, counted from the first $o. Up to 16 bytes behind the output may be
;; written to, and as many behind the texts are read. The numbers of the parts change.
(func $texts_join (export "texts_join") (param $parts i32) (param $count i32) (param $rows i32) (param $ends i32) (param $o i32)
	(local $first i32) (local $part i32) (local $last i32) (local $offsets i32) (local $from i32) (local $stop i32)
	(local.set $first (local.get $o))
	(local.set $last (i32.add (local.get $parts) (i32.mul (local.get $count) (i32.const 12))))
	(local.set $rows (i32.add (local.get $ends) (i32.shl (local.get $rows) (i32.const 2))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $ends) (local.get $rows)))
			(local.set $part (local.get $parts))
			(loop $piece
				(local.set $offsets (i32.load (local.get $part)))
				(local.set $from (i32.load (local.get $offsets)))
				(local.set $stop (i32.add (local.get $o) (i32.sub (i32.load offset=4 (local.get $offsets)) (local.get $from))))
				(local.set $from (i32.add (local.get $from) (i32.load offset=4 (local.get $part))))
				(i32.store (local.get $part) (i32.add (local.get $offsets) (i32.load offset=8 (local.get $part))))
				(loop $copy
					(v128.store (local.get $o) (v128.load (local.get $from)))
					(local.set $o (i32.add (local.get $o) (i32.const 16)))
					(local.set $from (i32.add (local.get $from) (i32.const 16)))
					(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
				(local.set $o (local.get $stop))
				(local.set $part (i32.add (local.get $part) (i32.const 12)))
				(br_if $piece (i32.lt_u (local.get $part) (local.get $last))))
			(i32.store (local.get $ends) (i32.sub (local.get $o) (local.get $first)))
			(local.set $ends (i32.add (local.get $ends) (i32.const 4)))
			(br $next))))
