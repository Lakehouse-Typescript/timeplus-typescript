;; Writes $rows texts with their sizes in front to $o. $offsets has the start of each text and then the end of the last, counted from $chars.
;; Up to 16 bytes behind the output may be written to, and as many behind the texts are read. Gives the end of the output.
(func $texts_write (export "texts_write") (param $offsets i32) (param $rows i32) (param $chars i32) (param $o i32) (result i32)
	(local $last i32) (local $from i32) (local $size i32) (local $stop i32)
	(local.set $last (i32.add (local.get $offsets) (i32.shl (local.get $rows) (i32.const 2))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $offsets) (local.get $last)))
			(local.set $from (i32.load (local.get $offsets)))
			(local.set $offsets (i32.add (local.get $offsets) (i32.const 4)))
			(local.set $size (i32.sub (i32.load (local.get $offsets)) (local.get $from)))
			(local.set $from (i32.add (local.get $chars) (local.get $from)))
			(local.set $stop (local.get $size))
			(block $short
				(loop $more
					(br_if $short (i32.lt_u (local.get $size) (i32.const 128)))
					(i32.store8 (local.get $o) (i32.or (local.get $size) (i32.const 128)))
					(local.set $o (i32.add (local.get $o) (i32.const 1)))
					(local.set $size (i32.shr_u (local.get $size) (i32.const 7)))
					(br $more)))
			(i32.store8 (local.get $o) (local.get $size))
			(local.set $o (i32.add (local.get $o) (i32.const 1)))
			(local.set $stop (i32.add (local.get $o) (local.get $stop)))
			(loop $copy
				(v128.store (local.get $o) (v128.load (local.get $from)))
				(local.set $o (i32.add (local.get $o) (i32.const 16)))
				(local.set $from (i32.add (local.get $from) (i32.const 16)))
				(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
			(local.set $o (local.get $stop))
			(br $next)))
	(local.get $o))
