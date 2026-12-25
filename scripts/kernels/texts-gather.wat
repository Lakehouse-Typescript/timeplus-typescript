;; Writes some texts of a column one behind the other to $o. $rows has $count numbers of rows, where negative ones stand for empty texts.
;; $offsets has the start of each text and then the end of the last, counted from $chars. Up to 16 bytes behind the texts may be written
;; to, and as many behind $chars are read.
(func $texts_gather (export "texts_gather") (param $rows i32) (param $count i32) (param $offsets i32) (param $chars i32) (param $o i32)
	(local $last i32) (local $row i32) (local $from i32) (local $stop i32)
	(local.set $last (i32.add (local.get $rows) (i32.shl (local.get $count) (i32.const 2))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $rows) (local.get $last)))
			(local.set $row (i32.load (local.get $rows)))
			(local.set $rows (i32.add (local.get $rows) (i32.const 4)))
			(br_if $next (i32.lt_s (local.get $row) (i32.const 0)))
			(local.set $row (i32.add (local.get $offsets) (i32.shl (local.get $row) (i32.const 2))))
			(local.set $from (i32.load (local.get $row)))
			(local.set $stop (i32.add (local.get $o) (i32.sub (i32.load offset=4 (local.get $row)) (local.get $from))))
			(local.set $from (i32.add (local.get $chars) (local.get $from)))
			(loop $copy
				(v128.store (local.get $o) (v128.load (local.get $from)))
				(local.set $o (i32.add (local.get $o) (i32.const 16)))
				(local.set $from (i32.add (local.get $from) (i32.const 16)))
				(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
			(local.set $o (local.get $stop))
			(br $next))))
