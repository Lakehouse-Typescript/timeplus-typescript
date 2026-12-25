;; Reads up to $rows texts from [$p, $end), each with its size in front, as far as they are complete. Their ends, counted from $base, go to $ends
;; and the texts one behind the other to $o. $result gets the place behind the last one that was read. Gives the number of texts.
;; Up to 16 bytes behind the texts may be written to, and as many behind $end are read.
(func $texts_read (export "texts_read") (param $p i32) (param $end i32) (param $rows i32) (param $base i32) (param $ends i32) (param $o i32) (param $result i32) (result i32)
	(local $size i32) (local $byte i32) (local $shift i32) (local $stop i32) (local $from i32) (local $first i32) (local $last i32) (local $q i32)
	(local.set $first (local.get $ends))
	(local.set $last (i32.add (local.get $ends) (i32.shl (local.get $rows) (i32.const 2))))
	(local.set $base (i32.sub (local.get $base) (local.get $o)))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $ends) (local.get $last)))
			(br_if $done (i32.ge_u (local.get $p) (local.get $end)))
			(local.set $size (i32.load8_u (local.get $p)))
			(local.set $from (i32.add (local.get $p) (i32.const 1)))
			(if (i32.gt_u (local.get $size) (i32.const 127)) (then
				(local.set $size (i32.and (local.get $size) (i32.const 127)))
				(local.set $shift (i32.const 7))
				(loop $more
					(br_if $done (i32.or (i32.ge_u (local.get $from) (local.get $end)) (i32.gt_u (local.get $shift) (i32.const 21))))
					(local.set $byte (i32.load8_u (local.get $from)))
					(local.set $from (i32.add (local.get $from) (i32.const 1)))
					(local.set $size (i32.or (local.get $size) (i32.shl (i32.and (local.get $byte) (i32.const 127)) (local.get $shift))))
					(local.set $shift (i32.add (local.get $shift) (i32.const 7)))
					(br_if $more (i32.gt_u (local.get $byte) (i32.const 127))))))
			(br_if $done (i32.gt_u (local.get $size) (i32.sub (local.get $end) (local.get $from))))
			(local.set $p (i32.add (local.get $from) (local.get $size)))
			(local.set $stop (i32.add (local.get $o) (local.get $size)))
			(loop $copy
				(v128.store (local.get $o) (v128.load (local.get $from)))
				(local.set $o (i32.add (local.get $o) (i32.const 16)))
				(local.set $from (i32.add (local.get $from) (i32.const 16)))
				(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
			(local.set $o (local.get $stop))
			(i32.store (local.get $ends) (i32.add (local.get $base) (local.get $o)))
			(local.set $ends (i32.add (local.get $ends) (i32.const 4)))
			(br $next)))
	(i32.store (local.get $result) (local.get $p))
	(i32.shr_u (i32.sub (local.get $ends) (local.get $first)) (i32.const 2)))
