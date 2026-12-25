;; Writes $rows rows to $o, each out of the texts of $count cells, and gives the end of the output. A cell has five numbers in $cells: the
;; places of the starts and of the ends of its texts, what to add to these, and the place and the length of what stands in front of the cell
;; in every row. Behind each row come the $size bytes at $tail. Up to 16 bytes behind the output may be written to, and as many behind the
;; texts are read.
(func $rows_join (export "rows_join") (param $cells i32) (param $count i32) (param $rows i32) (param $tail i32) (param $size i32) (param $o i32) (result i32)
	(local $row i32) (local $cell i32) (local $last i32) (local $from i32) (local $stop i32)
	(local.set $last (i32.add (local.get $cells) (i32.mul (local.get $count) (i32.const 20))))
	(local.set $rows (i32.shl (local.get $rows) (i32.const 2)))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $row) (local.get $rows)))
			(local.set $cell (local.get $cells))
			(loop $piece
				(local.set $from (i32.load offset=12 (local.get $cell)))
				(local.set $stop (i32.add (local.get $o) (i32.load offset=16 (local.get $cell))))
				(loop $front
					(v128.store (local.get $o) (v128.load (local.get $from)))
					(local.set $o (i32.add (local.get $o) (i32.const 16)))
					(local.set $from (i32.add (local.get $from) (i32.const 16)))
					(br_if $front (i32.lt_u (local.get $o) (local.get $stop))))
				(local.set $o (local.get $stop))
				(local.set $from (i32.load (i32.add (i32.load (local.get $cell)) (local.get $row))))
				(local.set $stop (i32.add (local.get $o) (i32.sub
					(i32.load (i32.add (i32.load offset=4 (local.get $cell)) (local.get $row)))
					(local.get $from))))
				(local.set $from (i32.add (local.get $from) (i32.load offset=8 (local.get $cell))))
				(loop $copy
					(v128.store (local.get $o) (v128.load (local.get $from)))
					(local.set $o (i32.add (local.get $o) (i32.const 16)))
					(local.set $from (i32.add (local.get $from) (i32.const 16)))
					(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
				(local.set $o (local.get $stop))
				(local.set $cell (i32.add (local.get $cell) (i32.const 20)))
				(br_if $piece (i32.lt_u (local.get $cell) (local.get $last))))
			(v128.store (local.get $o) (v128.load (local.get $tail)))
			(local.set $o (i32.add (local.get $o) (local.get $size)))
			(local.set $row (i32.add (local.get $row) (i32.const 4)))
			(br $next)))
	(local.get $o))
