<?php

function helper_round($n)
{
    return round($n, 2);
}

class Money
{
    public static function sum($items)
    {
        return array_sum($items);
    }
}

class Logger
{
    public function save($m)
    {
        echo $m;
    }
}
